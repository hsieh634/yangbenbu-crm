import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { decryptField, encryptField, type Prisma, type TenantTx } from '@yangbenbu/db';
import {
  ACTIVE_APPOINTMENT_STATUSES,
  carePlanContentSchema,
  diffDays,
  MAX_PATIENT_UPCOMING,
  questionnaireDefinitionSchema,
  scoreQuestionnaire,
  validateAnswers,
  type Answers,
  type AvailabilityResponse,
  type MeAppointment,
  type MeCarePlan,
  type MeDispense,
  type MeHome,
  type MeInvite,
  type MeInviteDetail,
  type MePackage,
  type MeQuestionnaireResult,
  type MeQueue,
  type ObservationItem,
  type QuestionnaireDefinition,
  type ScoreResult,
  type meBookSchema,
  type observationCreateSchema,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { RequestMeta } from '../../common/auth-context';
import { ClinicTimeService } from '../../common/clinic-time.service';
import { dbDate, isoDay } from '../../common/dates';
import { lockRow } from '../../common/locks';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ClinicService } from '../clinic/clinic.service';
import { boundPatientId, type PatientAuth } from '../patient-auth/patient.guard';
import { SchedulingService } from '../scheduling/scheduling.service';

const ACTIVE = [...ACTIVE_APPOINTMENT_STATUSES];
const WAITING_STATUSES = ['CHECKED_IN', 'WAITING'] as const;
const OPEN_VISIT = [
  'CHECKED_IN',
  'WAITING',
  'IN_CONSULTATION',
  'IN_TREATMENT',
  'PENDING_CHECKOUT',
] as const;
/** 病患可自行取消：預約時間 2 小時前 */
const CANCEL_CUTOFF_MS = 2 * 3_600_000;

/**
 * 病患端（LINE）API。patientId 一律取自 Session（boundPatientId），不接受前端傳入；
 * 所有查詢都在該診所的租戶交易內，並以 patientId 過濾。寫入操作以病患身分寫入稽核紀錄。
 */
@Injectable()
export class MeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly time: ClinicTimeService,
    private readonly scheduling: SchedulingService,
    private readonly clinic: ClinicService,
    private readonly audit: AuditService,
  ) {}

  private tenant<T>(p: PatientAuth, fn: (tx: TenantTx, patientId: string) => Promise<T>) {
    const patientId = boundPatientId(p);
    return this.prisma.tenant(p.clinicId, (tx) => fn(tx, patientId));
  }

  private log(
    tx: TenantTx,
    p: PatientAuth,
    meta: RequestMeta,
    action: string,
    resourceType: string,
    resourceId?: string,
    metadata?: Prisma.InputJsonValue,
  ) {
    return this.audit.recordInTx(tx, {
      clinicId: p.clinicId,
      actorPatientId: p.patientId,
      action,
      outcome: 'SUCCESS',
      resourceType,
      resourceId,
      patientId: p.patientId!,
      metadata,
      meta,
    });
  }

  // ── 首頁 ───────────────────────────────────────────────────────────
  async home(p: PatientAuth): Promise<MeHome> {
    const today = await this.time.today(p.clinicId);
    return this.tenant(p, async (tx, patientId) => {
      const [next, packages, constitution, plan, dispense, pending, queue] = await Promise.all([
        tx.appointment.findFirst({
          where: {
            patientId,
            status: { in: ['BOOKED', 'CONFIRMED'] },
            startAt: { gte: new Date() },
          },
          include: { doctor: { select: { id: true, name: true } } },
          orderBy: { startAt: 'asc' },
        }),
        this.packagesInTx(tx, patientId, today),
        tx.questionnaireResponse.findFirst({
          where: { patientId, template: { code: 'TCM_CONSTITUTION' } },
          orderBy: { submittedAt: 'desc' },
        }),
        tx.carePlan.findFirst({
          where: { patientId, status: 'ACTIVE' },
          orderBy: { activatedAt: 'desc' },
        }),
        tx.medicationDispense.findFirst({
          where: { patientId, voidedAt: null },
          orderBy: { dispensedOn: 'desc' },
        }),
        tx.questionnaireInvite.count({
          where: { patientId, status: 'PENDING', expiresAt: { gt: new Date() } },
        }),
        this.queueInTx(tx, patientId, today),
      ]);
      const services = await this.serviceNames(tx);
      let carePlan: MeHome['carePlan'] = null;
      if (plan) {
        const content = carePlanContentSchema.parse(JSON.parse(decryptField(plan.contentEnc)));
        const totalWeeks = Math.ceil(
          (diffDays(isoDay(plan.startDate), isoDay(plan.endDate)) + 1) / 7,
        );
        carePlan = {
          title: plan.title,
          week: Math.min(
            totalWeeks,
            Math.max(1, Math.floor(diffDays(isoDay(plan.startDate), today) / 7) + 1),
          ),
          totalWeeks,
          highlights: [
            ...content.lifestyle.slice(0, 2),
            ...content.dietAvoid.slice(0, 1).map((d) => `少碰：${d}`),
          ],
        };
      }
      return {
        nextAppointment: next ? this.toAppointment(next, services) : null,
        queue,
        packages,
        constitution: constitution
          ? { summary: constitution.summary, submittedAt: constitution.submittedAt.toISOString() }
          : null,
        carePlan,
        nextDispense: dispense
          ? { name: dispense.name, nextEligibleOn: isoDay(dispense.nextEligibleOn) }
          : null,
        pendingQuestionnaires: pending,
      };
    });
  }

  private async queueInTx(tx: TenantTx, patientId: string, today: string): Promise<MeQueue | null> {
    const visit = await tx.visit.findFirst({
      where: { patientId, visitDate: dbDate(today), status: { in: [...OPEN_VISIT] } },
      include: { doctor: { select: { id: true, name: true } } },
    });
    if (!visit) return null;
    const ahead = (WAITING_STATUSES as readonly string[]).includes(visit.status)
      ? await tx.visit.count({
          where: {
            visitDate: dbDate(today),
            doctorId: visit.doctorId,
            status: { in: [...WAITING_STATUSES] },
            checkedInAt: { lt: visit.checkedInAt },
          },
        })
      : 0;
    return {
      status: visit.status,
      doctor: visit.doctor,
      ahead,
      checkedInAt: visit.checkedInAt.toISOString(),
    };
  }

  queue(p: PatientAuth) {
    return this.time
      .today(p.clinicId)
      .then((today) => this.tenant(p, (tx, patientId) => this.queueInTx(tx, patientId, today)));
  }

  // ── 預約 ───────────────────────────────────────────────────────────
  private async serviceNames(tx: TenantTx) {
    return new Map(
      (await tx.service.findMany({ select: { id: true, name: true } })).map((s) => [s.id, s.name]),
    );
  }

  private toAppointment(
    a: {
      id: string;
      startAt: Date;
      status: MeAppointment['status'];
      serviceId: string | null;
      doctor: { id: string; name: string };
    },
    services: Map<string, string>,
  ): MeAppointment {
    return {
      id: a.id,
      startAt: a.startAt.toISOString(),
      doctor: a.doctor,
      service: a.serviceId ? { id: a.serviceId, name: services.get(a.serviceId) ?? '—' } : null,
      status: a.status,
      cancellable:
        (a.status === 'BOOKED' || a.status === 'CONFIRMED') &&
        a.startAt.getTime() - Date.now() > CANCEL_CUTOFF_MS,
    };
  }

  async appointments(
    p: PatientAuth,
  ): Promise<{ upcoming: MeAppointment[]; past: MeAppointment[] }> {
    return this.tenant(p, async (tx, patientId) => {
      const include = { doctor: { select: { id: true, name: true } } };
      const [upcoming, past, services] = await Promise.all([
        tx.appointment.findMany({
          where: { patientId, status: { in: ACTIVE }, startAt: { gte: new Date() } },
          include,
          orderBy: { startAt: 'asc' },
        }),
        tx.appointment.findMany({
          where: { patientId, startAt: { lt: new Date() } },
          include,
          orderBy: { startAt: 'desc' },
          take: 5,
        }),
        this.serviceNames(tx),
      ]);
      return {
        upcoming: upcoming.map((a) => this.toAppointment(a, services)),
        past: past.map((a) => this.toAppointment(a, services)),
      };
    });
  }

  /** 病患看到的時段只有「可預約／額滿」，不顯示其他人的預約人數 */
  async availability(p: PatientAuth, date: string): Promise<AvailabilityResponse> {
    boundPatientId(p);
    const res = await this.scheduling.availability({ clinicId: p.clinicId }, { date });
    return {
      date: res.date,
      doctors: res.doctors.map((d) => ({
        ...d,
        slots: d.slots
          .filter((s) => !s.past)
          .map((s) => ({ ...s, booked: s.booked >= s.capacity ? s.capacity : 0 })),
      })),
    };
  }

  async book(
    p: PatientAuth,
    input: z.output<typeof meBookSchema>,
    meta: RequestMeta,
  ): Promise<MeAppointment> {
    await this.clinic.assertDoctor(p.clinicId, input.doctorId);
    return this.tenant(p, async (tx, patientId) => {
      const upcoming = await tx.appointment.count({
        where: { patientId, status: { in: ['BOOKED', 'CONFIRMED'] }, startAt: { gte: new Date() } },
      });
      if (upcoming >= MAX_PATIENT_UPCOMING) {
        throw new ConflictException({
          code: 'TOO_MANY_UPCOMING',
          message: `線上最多保留 ${MAX_PATIENT_UPCOMING} 筆預約，如需更多請洽櫃檯`,
        });
      }
      const a = await this.scheduling.bookInTx(tx, p.clinicId, {
        patientId,
        doctorId: input.doctorId,
        startAt: new Date(input.startAt),
        serviceId: input.serviceId ?? null,
        source: 'LINE',
        createdById: null,
      });
      await this.log(tx, p, meta, 'appointment.create', 'Appointment', a.id, {
        startAt: a.startAt.toISOString(),
        via: 'line',
      });
      return this.toAppointment(a, await this.serviceNames(tx));
    });
  }

  async cancel(p: PatientAuth, id: string, meta: RequestMeta) {
    await this.tenant(p, async (tx, patientId) => {
      if (!(await lockRow(tx, 'appointment', id))) throw new NotFoundException();
      const a = await tx.appointment.findUniqueOrThrow({ where: { id } });
      // 別人的預約：與不存在相同
      if (a.patientId !== patientId) throw new NotFoundException();
      if (a.status !== 'BOOKED' && a.status !== 'CONFIRMED') {
        throw new ConflictException({ code: 'NOT_CANCELLABLE', message: '這筆預約無法取消' });
      }
      if (a.startAt.getTime() - Date.now() <= CANCEL_CUTOFF_MS) {
        throw new ConflictException({
          code: 'TOO_LATE',
          message: '預約時間 2 小時內無法線上取消，請致電診所',
        });
      }
      await tx.appointment.update({
        where: { id },
        data: { status: 'CANCELLED', cancelReason: '病患於 LINE 取消', cancelledAt: new Date() },
      });
      await this.log(tx, p, meta, 'appointment.cancel', 'Appointment', id, { via: 'line' });
    });
  }

  // ── 問卷 ───────────────────────────────────────────────────────────
  async invites(p: PatientAuth): Promise<MeInvite[]> {
    return this.tenant(p, async (tx, patientId) => {
      const rows = await tx.questionnaireInvite.findMany({
        where: { patientId, status: 'PENDING', expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
      });
      const templates = new Map(
        (
          await tx.questionnaireTemplate.findMany({
            where: { id: { in: rows.map((r) => r.templateId) } },
          })
        ).map((t) => [t.id, t]),
      );
      return rows.map((r) => {
        const t = templates.get(r.templateId)!;
        return {
          id: r.id,
          template: { id: t.id, name: t.name, description: t.description },
          createdAt: r.createdAt.toISOString(),
          expiresAt: r.expiresAt.toISOString(),
          hasDraft: !!r.draftEnc,
        };
      });
    });
  }

  private async openInvite(tx: TenantTx, patientId: string, id: string, lock = false) {
    if (lock && !(await lockRow(tx, 'questionnaire_invite', id))) throw new NotFoundException();
    const invite = await tx.questionnaireInvite.findFirst({ where: { id, patientId } });
    if (!invite)
      throw new NotFoundException({ code: 'INVITE_NOT_FOUND', message: '找不到這份問卷' });
    if (invite.status !== 'PENDING') {
      throw new ConflictException({ code: 'INVITE_CLOSED', message: '這份問卷已經填寫完成' });
    }
    if (invite.expiresAt <= new Date()) {
      throw new ConflictException({
        code: 'INVITE_EXPIRED',
        message: '這份問卷已過期，請洽診所重新發送',
      });
    }
    const template = await tx.questionnaireTemplate.findUniqueOrThrow({
      where: { id: invite.templateId },
    });
    return { invite, template };
  }

  async invite(p: PatientAuth, id: string): Promise<MeInviteDetail> {
    return this.tenant(p, async (tx, patientId) => {
      const { invite, template } = await this.openInvite(tx, patientId, id);
      return {
        id: invite.id,
        template: { id: template.id, name: template.name, description: template.description },
        createdAt: invite.createdAt.toISOString(),
        expiresAt: invite.expiresAt.toISOString(),
        hasDraft: !!invite.draftEnc,
        definition: template.definition as unknown as QuestionnaireDefinition,
        draft: invite.draftEnc ? (JSON.parse(decryptField(invite.draftEnc)) as Answers) : {},
      };
    });
  }

  /** 暫存：答案加密存放，下次打開接著填 */
  async saveDraft(p: PatientAuth, id: string, answers: Record<string, unknown>) {
    const json = JSON.stringify(answers);
    if (json.length > 50_000)
      throw new BadRequestException({ code: 'DRAFT_TOO_LARGE', message: '內容過長' });
    await this.tenant(p, async (tx, patientId) => {
      await this.openInvite(tx, patientId, id, true);
      await tx.questionnaireInvite.update({
        where: { id },
        data: { draftEnc: encryptField(json) },
      });
    });
  }

  async submit(p: PatientAuth, id: string, raw: Record<string, unknown>, meta: RequestMeta) {
    return this.tenant(p, async (tx, patientId) => {
      const { template } = await this.openInvite(tx, patientId, id, true);
      const definition = questionnaireDefinitionSchema.parse(template.definition);
      const { answers, issues } = validateAnswers(definition, raw);
      if (issues.length) {
        throw new BadRequestException({
          code: 'INVALID_ANSWERS',
          message: '有題目尚未完成',
          errors: issues.map((i) => ({ path: i.questionId, message: i.message })),
        });
      }
      const result = scoreQuestionnaire(definition, answers);
      const r = await tx.questionnaireResponse.create({
        data: {
          patientId,
          templateId: template.id,
          templateVersion: template.version,
          definitionSnapshot: template.definition as Prisma.InputJsonValue,
          answersEnc: encryptField(JSON.stringify(answers)),
          result: result as unknown as Prisma.InputJsonValue,
          summary: result.summary,
          source: 'LINE',
        },
      });
      await tx.questionnaireInvite.update({
        where: { id },
        data: { status: 'COMPLETED', responseId: r.id, completedAt: new Date(), draftEnc: null },
      });
      await this.log(tx, p, meta, 'questionnaire.submit', 'QuestionnaireResponse', r.id, {
        via: 'line',
        template: template.code,
      });
      return { id: r.id, summary: result.summary };
    });
  }

  /** 病患可以看自己的問卷結果（體質判定、各面向分數） */
  async results(p: PatientAuth): Promise<MeQuestionnaireResult[]> {
    return this.tenant(p, async (tx, patientId) => {
      const rows = await tx.questionnaireResponse.findMany({
        where: { patientId },
        include: { template: { select: { name: true } } },
        orderBy: { submittedAt: 'desc' },
        take: 20,
      });
      return rows.map((r) => ({
        id: r.id,
        templateName: r.template.name,
        submittedAt: r.submittedAt.toISOString(),
        result: r.result as unknown as ScoreResult,
      }));
    });
  }

  // ── 健康紀錄 ───────────────────────────────────────────────────────
  async observations(p: PatientAuth): Promise<ObservationItem[]> {
    return this.tenant(p, async (tx, patientId) => {
      const rows = await tx.observation.findMany({
        where: {
          patientId,
          deletedAt: null,
          observedAt: { gte: new Date(Date.now() - 180 * 86_400_000) },
        },
        orderBy: { observedAt: 'asc' },
      });
      return rows.map((r) => ({
        id: r.id,
        type: r.type,
        value: Number(r.value),
        value2: r.value2 === null ? null : Number(r.value2),
        observedAt: r.observedAt.toISOString(),
        source: r.source,
        note: r.note,
        recordedBy: null,
      }));
    });
  }

  async addObservation(
    p: PatientAuth,
    input: z.output<typeof observationCreateSchema>,
    meta: RequestMeta,
  ) {
    return this.tenant(p, async (tx, patientId) => {
      const o = await tx.observation.create({
        data: {
          patientId,
          type: input.type,
          value: input.value,
          value2: input.type === 'BLOOD_PRESSURE' ? (input.value2 ?? null) : null,
          observedAt: input.observedAt ? new Date(input.observedAt) : new Date(),
          note: input.note ?? null,
          source: 'PATIENT',
        },
      });
      await this.log(tx, p, meta, 'observation.create', 'Observation', o.id, {
        type: input.type,
        via: 'line',
      });
      return { id: o.id };
    });
  }

  // ── 調理方案、療程、領藥 ───────────────────────────────────────────
  async carePlan(p: PatientAuth): Promise<MeCarePlan | null> {
    const today = await this.time.today(p.clinicId);
    return this.tenant(p, async (tx, patientId) => {
      const plan = await tx.carePlan.findFirst({
        where: { patientId, status: 'ACTIVE' },
        orderBy: { activatedAt: 'desc' },
      });
      if (!plan) return null;
      const c = carePlanContentSchema.parse(JSON.parse(decryptField(plan.contentEnc)));
      const totalWeeks = Math.ceil(
        (diffDays(isoDay(plan.startDate), isoDay(plan.endDate)) + 1) / 7,
      );
      return {
        title: plan.title,
        startDate: isoDay(plan.startDate),
        endDate: isoDay(plan.endDate),
        week: Math.min(
          totalWeeks,
          Math.max(1, Math.floor(diffDays(isoDay(plan.startDate), today) / 7) + 1),
        ),
        totalWeeks,
        goals: c.goals,
        treatment: c.treatment,
        dietDo: c.dietDo,
        dietAvoid: c.dietAvoid,
        lifestyle: c.lifestyle,
        acupressure: c.acupressure,
      };
    });
  }

  private async packagesInTx(tx: TenantTx, patientId: string, today: string): Promise<MePackage[]> {
    const rows = await tx.patientPackage.findMany({
      where: { patientId, expiresOn: { gte: dbDate(today) } },
      include: { usages: { select: { quantity: true } } },
      orderBy: { expiresOn: 'asc' },
    });
    return rows
      .map((r) => ({
        id: r.id,
        name: r.name,
        total: r.totalSessions,
        remaining: r.totalSessions - r.usages.reduce((s, u) => s + u.quantity, 0),
        expiresOn: isoDay(r.expiresOn),
      }))
      .filter((r) => r.remaining > 0);
  }

  async packages(p: PatientAuth): Promise<MePackage[]> {
    const today = await this.time.today(p.clinicId);
    return this.tenant(p, (tx, patientId) => this.packagesInTx(tx, patientId, today));
  }

  async dispenses(p: PatientAuth): Promise<MeDispense[]> {
    return this.tenant(p, async (tx, patientId) => {
      const rows = await tx.medicationDispense.findMany({
        where: { patientId, voidedAt: null },
        orderBy: { dispensedOn: 'desc' },
        take: 10,
      });
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        days: r.days,
        dispensedOn: isoDay(r.dispensedOn),
        nextEligibleOn: isoDay(r.nextEligibleOn),
      }));
    });
  }
}
