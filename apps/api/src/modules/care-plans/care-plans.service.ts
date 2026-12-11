import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  createCarePlanTasks,
  decryptField,
  encryptField,
  type CarePlan,
  type Prisma,
  type TenantTx,
} from '@yangbenbu/db';
import {
  carePlanContentSchema,
  LIFESTYLE_FIELDS,
  type CarePlanContent,
  type CarePlanItem,
  type CarePlanTemplateItem,
  type carePlanCloseSchema,
  type carePlanCreateSchema,
  type carePlanTemplateUpsertSchema,
  type carePlanUpdateSchema,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CUSTOM_ROLE_SELECT, membershipHas } from '../../common/membership-permissions';
import { dbDate, isoDay } from '../../common/dates';
import { lockRow } from '../../common/locks';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import { findPatientOrThrow } from '../patients/patients.service';

const decodeContent = (enc: string): CarePlanContent =>
  carePlanContentSchema.parse(JSON.parse(decryptField(enc)));

/**
 * 調理方案：DRAFT → ACTIVE → COMPLETED／REVOKED
 *
 * - 醫師（care_plan:write）開立與修改全部內容
 * - 健康管理師（care_plan:write_lifestyle）只能修改飲食宜忌與生活建議
 * - 啟用時依追蹤節點產生追蹤任務；結束時未完成的任務改為略過
 * - 內容加密儲存（含目標、療程建議等醫療資訊）
 */
@Injectable()
export class CarePlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ── 範本 ───────────────────────────────────────────────────────────
  async templates(auth: AuthContext): Promise<CarePlanTemplateItem[]> {
    const rows = await this.prisma.tenant(auth.clinicId, (tx) =>
      tx.carePlanTemplate.findMany({ orderBy: { createdAt: 'asc' } }),
    );
    return rows.map((t) => ({
      id: t.id,
      name: t.name,
      durationWeeks: t.durationWeeks,
      description: t.description,
      content: carePlanContentSchema.parse(t.content),
      isActive: t.isActive,
    }));
  }

  async upsertTemplate(
    auth: AuthContext,
    id: string | null,
    input: z.output<typeof carePlanTemplateUpsertSchema>,
    meta: RequestMeta,
  ) {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const dup = await tx.carePlanTemplate.findFirst({
        where: { name: input.name, id: id ? { not: id } : undefined },
      });
      if (dup)
        throw new ConflictException({
          code: 'DUPLICATE_NAME',
          message: `已有名為「${input.name}」的範本`,
        });
      const data = {
        name: input.name,
        durationWeeks: input.durationWeeks,
        description: input.description ?? null,
        content: input.content as unknown as Prisma.InputJsonValue,
        isActive: input.isActive,
      };
      let templateId = id;
      if (id) {
        if (!(await tx.carePlanTemplate.findFirst({ where: { id } })))
          throw new NotFoundException();
        await tx.carePlanTemplate.update({ where: { id }, data });
      } else {
        templateId = (await tx.carePlanTemplate.create({ data })).id;
      }
      await this.audit.log(
        tx,
        auth,
        meta,
        id ? 'settings.care_plan_template.update' : 'settings.care_plan_template.create',
        {
          resourceType: 'CarePlanTemplate',
          resourceId: templateId!,
          metadata: { name: input.name },
        },
      );
      return { id: templateId };
    });
  }

  // ── 病患方案 ────────────────────────────────────────────────────────
  private async toItems(tx: TenantTx, plans: CarePlan[]): Promise<CarePlanItem[]> {
    const templateIds = [
      ...new Set(plans.map((p) => p.templateId).filter((v): v is string => !!v)),
    ];
    const [templates, taskCounts] = await Promise.all([
      tx.carePlanTemplate.findMany({
        where: { id: { in: templateIds } },
        select: { id: true, name: true },
      }),
      tx.followUpTask.groupBy({
        by: ['carePlanId', 'status'],
        where: { carePlanId: { in: plans.map((p) => p.id) } },
        _count: { _all: true },
      }),
    ]);
    const staffIds = [
      ...new Set(
        plans.flatMap((p) => [p.createdById, p.assigneeId]).filter((v): v is string => !!v),
      ),
    ];
    const staff = new Map(
      (
        await this.prisma.staff.findMany({
          where: { id: { in: staffIds } },
          select: { id: true, name: true },
        })
      ).map((s) => [s.id, s]),
    );
    const names = new Map(templates.map((t) => [t.id, t.name]));
    return plans.map((p) => {
      const counts = taskCounts.filter((c) => c.carePlanId === p.id);
      return {
        id: p.id,
        patientId: p.patientId,
        title: p.title,
        status: p.status,
        startDate: isoDay(p.startDate),
        endDate: isoDay(p.endDate),
        content: decodeContent(p.contentEnc),
        templateName: p.templateId ? (names.get(p.templateId) ?? null) : null,
        createdBy: p.createdById ? (staff.get(p.createdById) ?? null) : null,
        assignee: p.assigneeId ? (staff.get(p.assigneeId) ?? null) : null,
        activatedAt: p.activatedAt?.toISOString() ?? null,
        closedAt: p.closedAt?.toISOString() ?? null,
        closeReason: p.closeReason,
        updatedAt: p.updatedAt.toISOString(),
        tasks: {
          total: counts.reduce((s, c) => s + c._count._all, 0),
          done: counts.filter((c) => c.status === 'DONE').reduce((s, c) => s + c._count._all, 0),
        },
      };
    });
  }

  async list(auth: AuthContext, patientId: string, meta: RequestMeta): Promise<CarePlanItem[]> {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      const plans = await tx.carePlan.findMany({
        where: { patientId },
        orderBy: { createdAt: 'desc' },
      });
      await this.audit.log(tx, auth, meta, 'care_plan.list', {
        resourceType: 'CarePlan',
        patientId,
        metadata: { returned: plans.length },
      });
      return this.toItems(tx, plans);
    });
  }

  async create(
    auth: AuthContext,
    patientId: string,
    input: z.output<typeof carePlanCreateSchema>,
    meta: RequestMeta,
  ): Promise<CarePlanItem> {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      let content = input.content;
      if (input.templateId) {
        const t = await tx.carePlanTemplate.findFirst({
          where: { id: input.templateId, isActive: true },
        });
        if (!t)
          throw new NotFoundException({ code: 'TEMPLATE_NOT_FOUND', message: '找不到方案範本' });
        // 從範本帶入內容，醫師可再調整
        content ??= carePlanContentSchema.parse(t.content);
      }
      content ??= carePlanContentSchema.parse({});
      const plan = await tx.carePlan.create({
        data: {
          patientId,
          templateId: input.templateId ?? null,
          title: input.title,
          startDate: dbDate(input.startDate),
          endDate: dbDate(input.endDate),
          contentEnc: encryptField(JSON.stringify(content)),
          afterVisitDays: content.afterVisitDays,
          createdById: auth.staffId,
          updatedById: auth.staffId,
        },
      });
      await this.audit.log(tx, auth, meta, 'care_plan.create', {
        resourceType: 'CarePlan',
        resourceId: plan.id,
        patientId,
        metadata: { templateId: input.templateId ?? null },
      });
      return (await this.toItems(tx, [plan]))[0]!;
    });
  }

  private async lockPlan(tx: TenantTx, id: string) {
    if (!(await lockRow(tx, 'care_plan', id))) {
      throw new NotFoundException({ code: 'CARE_PLAN_NOT_FOUND', message: '找不到這份調理方案' });
    }
    return tx.carePlan.findUniqueOrThrow({ where: { id } });
  }

  async update(
    auth: AuthContext,
    id: string,
    input: z.output<typeof carePlanUpdateSchema>,
    meta: RequestMeta,
  ): Promise<CarePlanItem> {
    const fullAccess = auth.permissions.has('care_plan:write');
    const requested = [
      ...(input.title !== undefined ? ['title'] : []),
      ...(input.startDate !== undefined ? ['startDate'] : []),
      ...(input.endDate !== undefined ? ['endDate'] : []),
      ...Object.keys(input.content ?? {}).filter(
        (k) => input.content?.[k as keyof CarePlanContent] !== undefined,
      ),
    ];
    if (!fullAccess) {
      const disallowed = requested.filter(
        (f) => !(LIFESTYLE_FIELDS as readonly string[]).includes(f),
      );
      if (disallowed.length) {
        throw new ForbiddenException({
          code: 'FIELD_FORBIDDEN',
          message: '健康管理師只能修改飲食宜忌與生活建議',
        });
      }
    }

    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const plan = await this.lockPlan(tx, id);
      if (plan.status === 'COMPLETED' || plan.status === 'REVOKED') {
        throw new ConflictException({ code: 'PLAN_CLOSED', message: '方案已結束，不能再修改' });
      }
      // 執行中的方案不能改日期與追蹤節點（任務已依此產生）
      if (
        plan.status === 'ACTIVE' &&
        requested.some((f) => ['startDate', 'endDate', 'followUps'].includes(f))
      ) {
        throw new ConflictException({
          code: 'PLAN_ACTIVE',
          message: '執行中的方案不能修改日期與追蹤節點，請改為新增追蹤任務',
        });
      }
      const before = decodeContent(plan.contentEnc);
      const content = carePlanContentSchema.parse({
        ...before,
        ...stripUndefined(input.content ?? {}),
      });
      const startDate = input.startDate ?? isoDay(plan.startDate);
      const endDate = input.endDate ?? isoDay(plan.endDate);
      if (startDate > endDate)
        throw new BadRequestException({ code: 'INVALID_DATES', message: '結束日不能早於開始日' });

      const updated = await tx.carePlan.update({
        where: { id },
        data: {
          title: input.title,
          startDate: dbDate(startDate),
          endDate: dbDate(endDate),
          contentEnc: encryptField(JSON.stringify(content)),
          afterVisitDays: content.afterVisitDays,
          updatedById: auth.staffId,
        },
      });
      await this.audit.log(tx, auth, meta, 'care_plan.update', {
        resourceType: 'CarePlan',
        resourceId: id,
        patientId: plan.patientId,
        metadata: { changed: requested },
      });
      return (await this.toItems(tx, [updated]))[0]!;
    });
  }

  /** 啟用：指定負責人，依追蹤節點產生任務 */
  async activate(
    auth: AuthContext,
    id: string,
    assigneeId: string,
    meta: RequestMeta,
  ): Promise<CarePlanItem> {
    const membership = await this.prisma.clinicMembership.findFirst({
      where: {
        clinicId: auth.clinicId,
        staffId: assigneeId,
        isActive: true,
        staff: { isActive: true },
      },
      include: CUSTOM_ROLE_SELECT,
    });
    if (!membership || !membershipHas(membership, 'follow_up:write')) {
      throw new BadRequestException({
        code: 'INVALID_ASSIGNEE',
        message: '負責人必須是可以處理追蹤任務的人員',
      });
    }
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const plan = await this.lockPlan(tx, id);
      if (plan.status !== 'DRAFT') {
        throw new ConflictException({ code: 'NOT_DRAFT', message: '只有草稿可以啟用' });
      }
      const content = decodeContent(plan.contentEnc);
      const updated = await tx.carePlan.update({
        where: { id },
        data: { status: 'ACTIVE', activatedAt: new Date(), assigneeId, updatedById: auth.staffId },
      });
      const tasks = await createCarePlanTasks(
        tx,
        updated,
        content.followUps,
        assigneeId,
        auth.staffId,
      );
      await this.audit.log(tx, auth, meta, 'care_plan.activate', {
        resourceType: 'CarePlan',
        resourceId: id,
        patientId: plan.patientId,
        metadata: { assigneeId, tasks },
      });
      return (await this.toItems(tx, [updated]))[0]!;
    });
  }

  async close(
    auth: AuthContext,
    id: string,
    input: z.output<typeof carePlanCloseSchema>,
    meta: RequestMeta,
  ) {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const plan = await this.lockPlan(tx, id);
      if (plan.status === 'COMPLETED' || plan.status === 'REVOKED') {
        throw new ConflictException({ code: 'PLAN_CLOSED', message: '方案已結束' });
      }
      if (plan.status === 'DRAFT' && input.status === 'COMPLETED') {
        throw new ConflictException({
          code: 'NOT_ACTIVE',
          message: '草稿不能標記為完成，請改為中止',
        });
      }
      const updated = await tx.carePlan.update({
        where: { id },
        data: {
          status: input.status,
          closedAt: new Date(),
          closeReason: input.reason ?? null,
          updatedById: auth.staffId,
        },
      });
      const { count } = await tx.followUpTask.updateMany({
        where: { carePlanId: id, status: 'OPEN' },
        data: {
          status: 'SKIPPED',
          skipReason: '調理方案已結束',
          completedAt: new Date(),
          completedById: auth.staffId,
        },
      });
      await this.audit.log(tx, auth, meta, 'care_plan.close', {
        resourceType: 'CarePlan',
        resourceId: id,
        patientId: plan.patientId,
        metadata: { status: input.status, skippedTasks: count },
      });
      return (await this.toItems(tx, [updated]))[0]!;
    });
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
