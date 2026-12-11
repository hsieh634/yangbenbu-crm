import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Global,
  HttpCode,
  HttpException,
  HttpStatus,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Prisma } from '@yangbenbu/db';
import {
  bindSchema,
  clinicSlugSchema,
  demoBoundLineUserId,
  demoLineLoginSchema,
  lineLoginSchema,
  maskName,
  type MeClinicInfo,
  type MeProfile,
} from '@yangbenbu/shared';
import type { FastifyReply } from 'fastify';
import type { z } from 'zod';
import type { RequestMeta } from '../../common/auth-context';
import { Public, ReqMeta } from '../../common/decorators';
import { PrismaService } from '../../common/prisma.service';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { env } from '../../config/env';
import { AuditService } from '../audit/audit.service';
import { LineVerifier } from './line-verifier';
import { PatientSessionService } from './patient-session.service';
import { AllowUnbound, CurrentPatient, PatientGuard, type PatientAuth } from './patient.guard';

const MAX_BIND_FAILURES = 5;
const BIND_LOCK_MS = 30 * 60_000;
const digits = (v: string) => v.replace(/\D/g, '');

@Injectable()
export class PatientAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: PatientSessionService,
    private readonly verifier: LineVerifier,
    private readonly audit: AuditService,
  ) {}

  async clinicBySlug(slug: string) {
    const clinic = await this.prisma.clinic.findUnique({ where: { slug } });
    if (!clinic)
      throw new NotFoundException({ code: 'CLINIC_NOT_FOUND', message: '找不到這家診所' });
    return clinic;
  }

  /** 示範站且這家診所沒有設定 LINE，才可以模擬登入 */
  private demoAllowed(clinic: { liffId: string | null; lineLoginChannelId: string | null }) {
    return env().DEMO_MODE && !clinic.liffId && !clinic.lineLoginChannelId;
  }

  async clinicInfo(slug: string): Promise<MeClinicInfo> {
    const c = await this.clinicBySlug(slug);
    return {
      clinic: { name: c.name, slug: c.slug },
      liffId: c.liffId,
      demoLogin: this.demoAllowed(c),
    };
  }

  private async activeBinding(clinicId: string, lineUserId: string) {
    return this.prisma.tenant(clinicId, (tx) =>
      tx.lineBinding.findFirst({ where: { lineUserId, unboundAt: null } }),
    );
  }

  private async startSession(
    reply: FastifyReply,
    clinicId: string,
    lineUserId: string,
    displayName: string | null,
    meta: RequestMeta,
    via: 'line' | 'demo',
  ) {
    const binding = await this.activeBinding(clinicId, lineUserId);
    await this.sessions.create(reply, {
      clinicId,
      lineUserId,
      displayName,
      patientId: binding?.patientId ?? null,
    });
    await this.audit.record({
      clinicId,
      actorPatientId: binding?.patientId ?? null,
      action: 'patient_portal.login',
      outcome: 'SUCCESS',
      patientId: binding?.patientId,
      metadata: { via, bound: !!binding },
      meta,
    });
    return { bound: !!binding };
  }

  async loginWithLine(
    input: z.output<typeof lineLoginSchema>,
    reply: FastifyReply,
    meta: RequestMeta,
  ) {
    const clinic = await this.clinicBySlug(input.clinicSlug);
    if (!clinic.lineLoginChannelId) {
      throw new ConflictException({
        code: 'LINE_NOT_CONFIGURED',
        message: '診所尚未設定 LINE 登入',
      });
    }
    const identity = await this.verifier.verify(input.idToken, clinic.lineLoginChannelId);
    return this.startSession(reply, clinic.id, identity.sub, identity.name, meta, 'line');
  }

  /**
   * 模擬 LINE 登入（示範站專用）：
   *   bound：示範資料中已綁定的 LINE 帳號，直接看到「我的養本簿」
   *   new：全新的 LINE 帳號，可以體驗綁定流程
   */
  async loginDemo(
    input: z.output<typeof demoLineLoginSchema>,
    reply: FastifyReply,
    meta: RequestMeta,
  ) {
    const clinic = await this.clinicBySlug(input.clinicSlug);
    if (!this.demoAllowed(clinic)) {
      throw new ForbiddenException({
        code: 'DEMO_LOGIN_DISABLED',
        message: '此診所不開放模擬登入',
      });
    }
    const lineUserId =
      input.persona === 'bound'
        ? demoBoundLineUserId(clinic.slug)
        : `Udemo-new-${randomBytes(8).toString('hex')}`;
    return this.startSession(
      reply,
      clinic.id,
      lineUserId,
      input.persona === 'bound' ? '示範病患' : '新朋友',
      meta,
      'demo',
    );
  }

  /** 示範站：列出幾位尚未綁定的示範病患（手機與生日），讓訪客體驗綁定 */
  async demoHints(slug: string) {
    const clinic = await this.clinicBySlug(slug);
    if (!this.demoAllowed(clinic)) throw new NotFoundException();
    const rows = await this.prisma.tenant(clinic.id, (tx) =>
      tx.patient.findMany({
        where: { deletedAt: null, lineBindings: { none: { unboundAt: null } } },
        select: { name: true, phone: true, birthDate: true },
        orderBy: { chartNo: 'asc' },
        take: 3,
      }),
    );
    return rows.map((r) => ({
      name: maskName(r.name),
      phone: r.phone,
      birthDate: r.birthDate.toISOString().slice(0, 10),
    }));
  }

  async profile(p: PatientAuth): Promise<MeProfile> {
    const clinic = await this.prisma.clinic.findUniqueOrThrow({ where: { id: p.clinicId } });
    const session = await this.prisma.patientSession.findUniqueOrThrow({
      where: { id: p.sessionId },
    });
    const patient = p.patientId
      ? await this.prisma.tenant(p.clinicId, (tx) =>
          tx.patient.findFirst({
            where: { id: p.patientId! },
            select: { name: true, chartNo: true },
          }),
        )
      : null;
    const lock = await this.bindLock(p);
    return {
      bound: !!patient,
      lineDisplayName: session.displayName,
      clinic: { name: clinic.name, slug: clinic.slug },
      patient,
      bindLockedUntil: lock?.toISOString() ?? null,
    };
  }

  /** 綁定鎖定以 LINE 帳號為單位（重新登入產生新 Session 也不會解鎖） */
  private async bindLock(p: PatientAuth): Promise<Date | null> {
    const locked = await this.prisma.patientSession.findFirst({
      where: {
        clinicId: p.clinicId,
        lineUserId: p.lineUserId,
        bindLockedUntil: { gt: new Date() },
      },
      orderBy: { bindLockedUntil: 'desc' },
    });
    return locked?.bindLockedUntil ?? null;
  }

  /**
   * 綁定：以手機與生日比對病患資料。
   * 失敗訊息不透露是哪一項不符；同一個 LINE 帳號 30 分鐘內失敗 5 次即鎖定 30 分鐘。
   */
  async bind(p: PatientAuth, input: z.output<typeof bindSchema>, meta: RequestMeta) {
    if (p.patientId) throw new ConflictException({ code: 'ALREADY_BOUND', message: '已經綁定了' });
    const lock = await this.bindLock(p);
    if (lock) {
      throw new HttpException(
        { code: 'BIND_LOCKED', message: '嘗試次數過多，請 30 分鐘後再試，或洽診所櫃檯協助' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const candidates = await this.prisma.tenant(p.clinicId, (tx) =>
      tx.patient.findMany({
        where: { deletedAt: null, birthDate: new Date(`${input.birthDate}T00:00:00Z`) },
        select: { id: true, phone: true },
      }),
    );
    const match = candidates.find((c) => digits(c.phone) === digits(input.phone));
    if (!match) {
      const s = await this.prisma.patientSession.update({
        where: { id: p.sessionId },
        data: { failedBindCount: { increment: 1 } },
      });
      const recent = await this.prisma.patientSession.aggregate({
        where: {
          clinicId: p.clinicId,
          lineUserId: p.lineUserId,
          createdAt: { gte: new Date(Date.now() - BIND_LOCK_MS) },
        },
        _sum: { failedBindCount: true },
      });
      if ((recent._sum.failedBindCount ?? s.failedBindCount) >= MAX_BIND_FAILURES) {
        await this.prisma.patientSession.update({
          where: { id: p.sessionId },
          data: { bindLockedUntil: new Date(Date.now() + BIND_LOCK_MS) },
        });
      }
      await this.audit.record({
        clinicId: p.clinicId,
        action: 'patient_portal.bind',
        outcome: 'FAILURE',
        metadata: { reason: 'mismatch' },
        meta,
      });
      throw new BadRequestException({
        code: 'BIND_MISMATCH',
        message: '查無符合的資料，請確認手機與生日，或洽診所櫃檯',
      });
    }

    try {
      await this.prisma.tenant(p.clinicId, async (tx) => {
        await tx.lineBinding.create({
          data: {
            lineUserId: p.lineUserId,
            patientId: match.id,
            displayName: p.displayName,
            consentAt: new Date(),
          },
        });
        await this.audit.recordInTx(tx, {
          clinicId: p.clinicId,
          actorPatientId: match.id,
          action: 'patient_portal.bind',
          outcome: 'SUCCESS',
          resourceType: 'LineBinding',
          patientId: match.id,
          meta,
        });
      });
    } catch (err) {
      // 部分唯一索引：這位病患已綁定其他 LINE 帳號
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'PATIENT_ALREADY_BOUND',
          message: '這份病患資料已綁定其他 LINE 帳號，請洽診所櫃檯',
        });
      }
      throw err;
    }
    await this.prisma.patientSession.update({
      where: { id: p.sessionId },
      data: { patientId: match.id },
    });
    return { bound: true };
  }

  async unbind(p: PatientAuth, reply: FastifyReply, meta: RequestMeta) {
    if (!p.patientId) return;
    await this.prisma.tenant(p.clinicId, async (tx) => {
      await tx.lineBinding.updateMany({
        where: { lineUserId: p.lineUserId, patientId: p.patientId!, unboundAt: null },
        data: { unboundAt: new Date() },
      });
      await this.audit.recordInTx(tx, {
        clinicId: p.clinicId,
        actorPatientId: p.patientId,
        action: 'patient_portal.unbind',
        outcome: 'SUCCESS',
        patientId: p.patientId!,
        meta,
      });
    });
    // 解除綁定後，之後綁定這份資料的人不應繼承先前授權給 App 的存取
    const grants = await this.prisma.smartGrant.findMany({
      where: { clinicId: p.clinicId, patientId: p.patientId, revokedAt: null },
      select: { id: true },
    });
    if (grants.length) {
      const now = new Date();
      const ids = grants.map((g) => g.id);
      await this.prisma.$transaction([
        this.prisma.smartGrant.updateMany({ where: { id: { in: ids } }, data: { revokedAt: now } }),
        this.prisma.smartToken.updateMany({
          where: { grantId: { in: ids }, revokedAt: null },
          data: { revokedAt: now },
        }),
      ]);
    }
    await this.sessions.revokeForLineUser(p.clinicId, p.lineUserId);
    this.sessions.clearCookie(reply);
  }
}

@Controller('me')
@Public() // 不走員工認證；病患端由 PatientGuard 驗證
export class PatientAuthController {
  constructor(
    private readonly auth: PatientAuthService,
    private readonly sessions: PatientSessionService,
  ) {}

  @Get('clinic/:slug')
  clinic(@Param('slug', new ZodPipe(clinicSlugSchema)) slug: string) {
    return this.auth.clinicInfo(slug);
  }

  @Get('demo-hints/:slug')
  demoHints(@Param('slug', new ZodPipe(clinicSlugSchema)) slug: string) {
    return this.auth.demoHints(slug);
  }

  @Post('auth/line')
  @HttpCode(200)
  line(
    @Body(new ZodPipe(lineLoginSchema)) body: z.output<typeof lineLoginSchema>,
    @Res({ passthrough: true }) reply: FastifyReply,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.auth.loginWithLine(body, reply, meta);
  }

  @Post('auth/demo')
  @HttpCode(200)
  demo(
    @Body(new ZodPipe(demoLineLoginSchema)) body: z.output<typeof demoLineLoginSchema>,
    @Res({ passthrough: true }) reply: FastifyReply,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.auth.loginDemo(body, reply, meta);
  }

  @Get()
  @UseGuards(PatientGuard)
  @AllowUnbound()
  profile(@CurrentPatient() p: PatientAuth) {
    return this.auth.profile(p);
  }

  @Post('bind')
  @HttpCode(200)
  @UseGuards(PatientGuard)
  @AllowUnbound()
  bind(
    @CurrentPatient() p: PatientAuth,
    @Body(new ZodPipe(bindSchema)) body: z.output<typeof bindSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.auth.bind(p, body, meta);
  }

  @Post('unbind')
  @HttpCode(204)
  @UseGuards(PatientGuard)
  unbind(
    @CurrentPatient() p: PatientAuth,
    @Res({ passthrough: true }) reply: FastifyReply,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.auth.unbind(p, reply, meta);
  }

  @Post('auth/logout')
  @HttpCode(204)
  @UseGuards(PatientGuard)
  @AllowUnbound()
  async logout(@CurrentPatient() p: PatientAuth, @Res({ passthrough: true }) reply: FastifyReply) {
    await this.sessions.revoke(p.sessionId);
    this.sessions.clearCookie(reply);
  }
}

@Global()
@Module({
  controllers: [PatientAuthController],
  providers: [PatientAuthService, PatientSessionService, LineVerifier, PatientGuard],
  exports: [PatientSessionService, PatientGuard, LineVerifier],
})
export class PatientAuthModule {}
