import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  OBSERVATION_TYPE_KEYS,
  observationCreateSchema,
  type ObservationItem,
  type ObservationType,
} from '@yangbenbu/shared';
import { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { PrismaService } from '../../common/prisma.service';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { AuditService } from '../audit/audit.service';
import { findPatientOrThrow } from '../patients/patients.service';

const listQuery = z.object({
  type: z.enum(OBSERVATION_TYPE_KEYS as [ObservationType, ...ObservationType[]]).optional(),
  days: z.coerce.number().int().min(1).max(3650).default(365),
});

/** 健康數據：體重、血壓、睡眠……。Phase 3 病患可在 LINE 自行記錄（source = PATIENT） */
@Injectable()
export class ObservationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(
    auth: AuthContext,
    patientId: string,
    q: z.infer<typeof listQuery>,
    meta: RequestMeta,
  ) {
    const rows = await this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      const rows = await tx.observation.findMany({
        where: {
          patientId,
          deletedAt: null,
          type: q.type,
          observedAt: { gte: new Date(Date.now() - q.days * 86_400_000) },
        },
        orderBy: { observedAt: 'asc' },
        take: 2000,
      });
      await this.audit.log(tx, auth, meta, 'observation.list', {
        resourceType: 'Observation',
        patientId,
        metadata: { type: q.type ?? 'all', returned: rows.length },
      });
      return rows;
    });
    const staffIds = [...new Set(rows.map((r) => r.recordedById).filter((v): v is string => !!v))];
    const staff = new Map(
      (
        await this.prisma.staff.findMany({
          where: { id: { in: staffIds } },
          select: { id: true, name: true },
        })
      ).map((s) => [s.id, s]),
    );
    return rows.map((r): ObservationItem => ({
      id: r.id,
      type: r.type,
      value: Number(r.value),
      value2: r.value2 === null ? null : Number(r.value2),
      observedAt: r.observedAt.toISOString(),
      source: r.source,
      note: r.note,
      recordedBy: r.recordedById ? (staff.get(r.recordedById) ?? null) : null,
    }));
  }

  async create(
    auth: AuthContext,
    patientId: string,
    input: z.output<typeof observationCreateSchema>,
    meta: RequestMeta,
  ) {
    const observedAt = input.observedAt ? new Date(input.observedAt) : new Date();
    if (observedAt.getTime() > Date.now() + 5 * 60_000) {
      throw new ConflictException({ code: 'FUTURE_TIME', message: '測量時間不能是未來' });
    }
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      const o = await tx.observation.create({
        data: {
          patientId,
          type: input.type,
          value: input.value,
          value2: input.type === 'BLOOD_PRESSURE' ? (input.value2 ?? null) : null,
          observedAt,
          note: input.note ?? null,
          recordedById: auth.staffId,
        },
      });
      await this.audit.log(tx, auth, meta, 'observation.create', {
        resourceType: 'Observation',
        resourceId: o.id,
        patientId,
        metadata: { type: input.type },
      });
      return { id: o.id };
    });
  }

  async remove(auth: AuthContext, id: string, meta: RequestMeta) {
    await this.prisma.tenant(auth.clinicId, async (tx) => {
      const o = await tx.observation.findFirst({ where: { id, deletedAt: null } });
      if (!o) throw new NotFoundException();
      await tx.observation.update({ where: { id }, data: { deletedAt: new Date() } });
      await this.audit.log(tx, auth, meta, 'observation.delete', {
        resourceType: 'Observation',
        resourceId: id,
        patientId: o.patientId,
      });
    });
  }
}

@Controller()
export class ObservationsController {
  constructor(private readonly observations: ObservationsService) {}

  @Get('patients/:id/observations')
  @RequirePermissions('health:read')
  list(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.observations.list(auth, id, q, meta);
  }

  @Post('patients/:id/observations')
  @RequirePermissions('health:write')
  create(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(observationCreateSchema)) body: z.output<typeof observationCreateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.observations.create(auth, id, body, meta);
  }

  @Delete('observations/:id')
  @HttpCode(204)
  @RequirePermissions('health:write')
  remove(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.observations.remove(auth, id, meta);
  }
}

@Module({ controllers: [ObservationsController], providers: [ObservationsService] })
export class ObservationsModule {}
