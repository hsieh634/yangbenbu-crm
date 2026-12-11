import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { decryptField, encryptField, type Prisma } from '@yangbenbu/db';
import {
  addDays,
  type CareContactCreateInput,
  type FollowUpCounts,
  type FollowUpListQuery,
  type FollowUpTaskItem,
  type followUpCreateSchema,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CUSTOM_ROLE_SELECT, membershipHas } from '../../common/membership-permissions';
import { ClinicTimeService } from '../../common/clinic-time.service';
import { dbDate, isoDay } from '../../common/dates';
import { lockRow } from '../../common/locks';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import { findPatientOrThrow } from '../patients/patients.service';

const include = {
  patient: { select: { id: true, name: true, chartNo: true, phone: true } },
  carePlan: { select: { id: true, title: true } },
  contacts: { orderBy: { contactedAt: 'desc' } },
} satisfies Prisma.FollowUpTaskInclude;
type TaskRow = Prisma.FollowUpTaskGetPayload<{ include: typeof include }>;

/**
 * 診後追蹤：任務清單（今日、逾期、即將到來、已完成）、關懷紀錄、略過。
 * 任務由調理方案、就診完成、療程到期自動產生，也可以手動建立。
 * 關懷內容含病患回饋，加密儲存。
 */
@Injectable()
export class FollowUpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly time: ClinicTimeService,
    private readonly audit: AuditService,
  ) {}

  private where(
    auth: AuthContext,
    q: FollowUpListQuery,
    today: string,
  ): Prisma.FollowUpTaskWhereInput {
    const t = dbDate(today);
    const base: Prisma.FollowUpTaskWhereInput = {
      patient: { deletedAt: null },
      patientId: q.patientId,
      assigneeId: q.assignee === 'me' ? auth.staffId : undefined,
    };
    switch (q.view) {
      case 'today':
        return { ...base, status: 'OPEN', dueDate: t };
      case 'overdue':
        return { ...base, status: 'OPEN', dueDate: { lt: t } };
      case 'upcoming':
        return { ...base, status: 'OPEN', dueDate: { gt: t, lte: dbDate(addDays(today, 30)) } };
      case 'done':
        return {
          ...base,
          status: { in: ['DONE', 'SKIPPED'] },
          completedAt: { gte: new Date(Date.now() - 30 * 86_400_000) },
        };
      case 'all':
        return base;
    }
  }

  async list(
    auth: AuthContext,
    q: FollowUpListQuery,
    meta: RequestMeta,
  ): Promise<FollowUpTaskItem[]> {
    const today = await this.time.today(auth.clinicId);
    const rows = await this.prisma.tenant(auth.clinicId, async (tx) => {
      if (q.patientId) await findPatientOrThrow(tx, q.patientId);
      const rows = await tx.followUpTask.findMany({
        where: this.where(auth, q, today),
        include,
        orderBy:
          q.view === 'done' ? { completedAt: 'desc' } : [{ dueDate: 'asc' }, { createdAt: 'asc' }],
        take: 300,
      });
      await this.audit.log(tx, auth, meta, 'follow_up.list', {
        resourceType: 'FollowUpTask',
        patientId: q.patientId,
        metadata: { view: q.view, assignee: q.assignee, returned: rows.length },
      });
      return rows;
    });
    return this.toItems(rows, today);
  }

  async counts(auth: AuthContext, assignee: 'me' | 'all'): Promise<FollowUpCounts> {
    const today = await this.time.today(auth.clinicId);
    const q = (view: FollowUpListQuery['view']) => this.where(auth, { view, assignee }, today);
    const [todayCount, overdue, upcoming] = await this.prisma.tenant(auth.clinicId, (tx) =>
      Promise.all([
        tx.followUpTask.count({ where: q('today') }),
        tx.followUpTask.count({ where: q('overdue') }),
        tx.followUpTask.count({ where: q('upcoming') }),
      ]),
    );
    return { today: todayCount, overdue, upcoming };
  }

  private async toItems(rows: TaskRow[], today: string): Promise<FollowUpTaskItem[]> {
    const staffIds = [
      ...new Set(
        rows
          .flatMap((r) => [r.assigneeId, ...r.contacts.map((c) => c.staffId)])
          .filter((v): v is string => !!v),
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
    return rows.map((r) => ({
      id: r.id,
      patient: r.patient,
      title: r.title,
      dueDate: isoDay(r.dueDate),
      status: r.status,
      overdue: r.status === 'OPEN' && isoDay(r.dueDate) < today,
      channel: r.channel,
      source: r.source,
      assignee: r.assigneeId ? (staff.get(r.assigneeId) ?? null) : null,
      carePlan: r.carePlan,
      completedAt: r.completedAt?.toISOString() ?? null,
      skipReason: r.skipReason,
      contacts: r.contacts.map((c) => ({
        id: c.id,
        channel: c.channel,
        outcome: c.outcome,
        note: c.noteEnc ? decryptField(c.noteEnc) : null,
        contactedAt: c.contactedAt.toISOString(),
        staff: c.staffId ? (staff.get(c.staffId) ?? null) : null,
      })),
    }));
  }

  private async assertAssignee(auth: AuthContext, assigneeId: string) {
    const m = await this.prisma.clinicMembership.findFirst({
      where: { clinicId: auth.clinicId, staffId: assigneeId, isActive: true },
      include: CUSTOM_ROLE_SELECT,
    });
    if (!m || !membershipHas(m, 'follow_up:write')) {
      throw new BadRequestException({
        code: 'INVALID_ASSIGNEE',
        message: '負責人必須是可以處理追蹤任務的人員',
      });
    }
  }

  async create(auth: AuthContext, input: z.output<typeof followUpCreateSchema>, meta: RequestMeta) {
    const assigneeId = input.assigneeId ?? auth.staffId;
    await this.assertAssignee(auth, assigneeId);
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, input.patientId);
      const t = await tx.followUpTask.create({
        data: {
          patientId: input.patientId,
          title: input.title,
          dueDate: dbDate(input.dueDate),
          channel: input.channel,
          source: 'MANUAL',
          assigneeId,
          createdById: auth.staffId,
        },
      });
      await this.audit.log(tx, auth, meta, 'follow_up.create', {
        resourceType: 'FollowUpTask',
        resourceId: t.id,
        patientId: input.patientId,
      });
      return { id: t.id };
    });
  }

  private async lockOpenTask(tx: Prisma.TransactionClient, id: string) {
    if (!(await lockRow(tx, 'follow_up_task', id))) {
      throw new NotFoundException({ code: 'TASK_NOT_FOUND', message: '找不到這筆追蹤任務' });
    }
    const task = await tx.followUpTask.findUniqueOrThrow({ where: { id } });
    if (task.status !== 'OPEN') {
      throw new ConflictException({ code: 'TASK_CLOSED', message: '這筆任務已經處理過了' });
    }
    return task;
  }

  /**
   * 記錄關懷：聯絡上 → 任務完成（可另外安排下一次追蹤）；
   * 沒聯絡上 → 任務維持待處理，可改到下一次要再打的日期。
   */
  async addContact(
    auth: AuthContext,
    id: string,
    input: CareContactCreateInput & { note?: string | null; nextFollowUpTitle?: string | null },
    meta: RequestMeta,
  ) {
    const today = await this.time.today(auth.clinicId);
    if (input.nextFollowUpDate && input.nextFollowUpDate < today) {
      throw new BadRequestException({ code: 'PAST_DATE', message: '下次追蹤日不能早於今天' });
    }
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const task = await this.lockOpenTask(tx, id);
      const contact = await tx.careContact.create({
        data: {
          taskId: id,
          patientId: task.patientId,
          channel: input.channel,
          outcome: input.outcome,
          noteEnc: input.note ? encryptField(input.note) : null,
          staffId: auth.staffId,
        },
      });
      let nextTaskId: string | null = null;
      if (input.outcome === 'REACHED') {
        await tx.followUpTask.update({
          where: { id },
          data: { status: 'DONE', completedAt: new Date(), completedById: auth.staffId },
        });
        if (input.nextFollowUpDate) {
          const next = await tx.followUpTask.create({
            data: {
              patientId: task.patientId,
              carePlanId: task.carePlanId,
              title: input.nextFollowUpTitle ?? '再次追蹤',
              dueDate: dbDate(input.nextFollowUpDate),
              channel: input.channel,
              source: 'MANUAL',
              assigneeId: task.assigneeId ?? auth.staffId,
              createdById: auth.staffId,
            },
          });
          nextTaskId = next.id;
        }
      } else if (input.nextFollowUpDate) {
        await tx.followUpTask.update({
          where: { id },
          data: { dueDate: dbDate(input.nextFollowUpDate) },
        });
      }
      await this.audit.log(tx, auth, meta, 'follow_up.contact', {
        resourceType: 'FollowUpTask',
        resourceId: id,
        patientId: task.patientId,
        metadata: { contactId: contact.id, outcome: input.outcome, nextTaskId },
      });
      return {
        contactId: contact.id,
        taskStatus: input.outcome === 'REACHED' ? 'DONE' : 'OPEN',
        nextTaskId,
      };
    });
  }

  async skip(auth: AuthContext, id: string, reason: string, meta: RequestMeta) {
    await this.prisma.tenant(auth.clinicId, async (tx) => {
      const task = await this.lockOpenTask(tx, id);
      await tx.followUpTask.update({
        where: { id },
        data: {
          status: 'SKIPPED',
          skipReason: reason,
          completedAt: new Date(),
          completedById: auth.staffId,
        },
      });
      await this.audit.log(tx, auth, meta, 'follow_up.skip', {
        resourceType: 'FollowUpTask',
        resourceId: id,
        patientId: task.patientId,
      });
    });
  }
}
