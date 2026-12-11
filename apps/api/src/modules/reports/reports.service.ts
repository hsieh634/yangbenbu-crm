import { ForbiddenException, Injectable } from '@nestjs/common';
import type { TenantTx } from '@yangbenbu/db';
import {
  addDays,
  diffDays,
  localDate,
  type ReportQuery,
  type ReportResult,
  type ReportType,
} from '@yangbenbu/shared';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { ClinicTimeService } from '../../common/clinic-time.service';
import { dbDate, isoDay } from '../../common/dates';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 1000) / 10}%` : '—');
const money = (n: number) => `NT$ ${Math.round(n).toLocaleString('en-US')}`;

function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  return days;
}

/**
 * 報表。依角色限制範圍：
 * - 管理者：全部報表、全診所
 * - 醫師：只有營運報表，且只看本人的數據
 * - 健康管理師：只有追蹤報表
 * 所有報表都可匯出 CSV（含 BOM，Excel 直接開啟不會亂碼），匯出會寫入稽核紀錄。
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly time: ClinicTimeService,
    private readonly audit: AuditService,
  ) {}

  allowedTypes(auth: AuthContext): ReportType[] {
    if (auth.role === 'ADMIN') return ['operations', 'packages', 'retention', 'follow-ups'];
    if (auth.role === 'DOCTOR') return ['operations'];
    if (auth.role === 'HEALTH_MANAGER') return ['follow-ups'];
    // 櫃檯、診務人員沒有報表；自訂角色加上「檢視報表」時看營運與療程（不含病患回診與追蹤）
    return ['operations', 'packages'];
  }

  async run(
    auth: AuthContext,
    type: ReportType,
    q: ReportQuery,
    meta: RequestMeta,
  ): Promise<ReportResult> {
    if (!this.allowedTypes(auth).includes(type)) {
      await this.audit.record({
        clinicId: auth.clinicId,
        actorStaffId: auth.staffId,
        actorRole: auth.role,
        action: 'access.denied',
        outcome: 'DENIED',
        metadata: { report: type },
        meta,
      });
      throw new ForbiddenException({
        code: 'REPORT_FORBIDDEN',
        message: '您的角色無法檢視這份報表',
      });
    }
    const { from } = await this.time.dayRange(auth.clinicId, q.from);
    const { to, tz } = await this.time.dayRange(auth.clinicId, q.to);
    const today = await this.time.today(auth.clinicId);
    const ctx = { auth, q, from, to, tz, today };

    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const result =
        type === 'operations'
          ? await this.operations(tx, ctx)
          : type === 'packages'
            ? await this.packages(tx, ctx)
            : type === 'retention'
              ? await this.retention(tx, ctx)
              : await this.followUps(tx, ctx);
      await this.audit.log(tx, auth, meta, q.format === 'csv' ? 'report.export' : 'report.read', {
        resourceType: 'Report',
        metadata: { type, from: q.from, to: q.to, scope: result.scope },
      });
      return result;
    });
  }

  // ── 營運 ───────────────────────────────────────────────────────────
  private async operations(tx: TenantTx, c: Ctx): Promise<ReportResult> {
    const self = c.auth.role === 'DOCTOR';
    const doctorFilter = self ? { doctorId: c.auth.staffId } : {};
    const [appointments, visits] = await Promise.all([
      tx.appointment.findMany({
        where: {
          startAt: { gte: c.from, lt: c.to },
          status: { not: 'CANCELLED' },
          ...doctorFilter,
        },
        select: { startAt: true, status: true, doctorId: true, source: true },
      }),
      tx.visit.findMany({
        where: {
          visitDate: { gte: dbDate(c.q.from), lte: dbDate(c.q.to) },
          status: { not: 'CANCELLED' },
          ...doctorFilter,
        },
        select: {
          visitDate: true,
          status: true,
          doctorId: true,
          checkedInAt: true,
          events: { where: { toStatus: 'IN_CONSULTATION' }, select: { createdAt: true }, take: 1 },
        },
      }),
    ]);
    const doctorIds = [
      ...new Set([...appointments.map((a) => a.doctorId), ...visits.map((v) => v.doctorId)]),
    ].filter((v): v is string => !!v);
    const names = new Map(
      (
        await this.prisma.staff.findMany({
          where: { id: { in: doctorIds } },
          select: { id: true, name: true },
        })
      ).map((s) => [s.id, s.name]),
    );
    // 未來的預約還沒發生，不計入到診率分母
    const past = appointments.filter(
      (a) =>
        a.status === 'CHECKED_IN' || a.status === 'NO_SHOW' || localDate(a.startAt, c.tz) < c.today,
    );
    const noShow = appointments.filter((a) => a.status === 'NO_SHOW').length;
    const arrived = appointments.filter((a) => a.status === 'CHECKED_IN').length;
    const completed = visits.filter((v) => v.status === 'COMPLETED').length;
    const waits = visits
      .map(
        (v) => v.events[0] && (v.events[0].createdAt.getTime() - v.checkedInAt.getTime()) / 60_000,
      )
      .filter((m): m is number => typeof m === 'number' && m >= 0);

    const days = eachDay(c.q.from, c.q.to);
    const apptByDay = new Map<string, number>();
    for (const a of appointments)
      apptByDay.set(
        localDate(a.startAt, c.tz),
        (apptByDay.get(localDate(a.startAt, c.tz)) ?? 0) + 1,
      );
    const visitByDay = new Map<string, number>();
    for (const v of visits)
      visitByDay.set(isoDay(v.visitDate), (visitByDay.get(isoDay(v.visitDate)) ?? 0) + 1);

    return {
      type: 'operations',
      from: c.q.from,
      to: c.q.to,
      scope: self ? 'self' : 'clinic',
      summary: [
        { label: '預約數', value: String(appointments.length), hint: '不含已取消' },
        { label: '到診率', value: pct(arrived, past.length), hint: `${arrived} / ${past.length}` },
        { label: '未到率', value: pct(noShow, past.length), hint: `${noShow} 人次` },
        { label: '完成就診', value: String(completed), hint: '含現場掛號' },
        {
          label: '平均等候',
          value: waits.length
            ? `${Math.round(waits.reduce((s, m) => s + m, 0) / waits.length)} 分`
            : '—',
          hint: '報到到開始看診',
        },
      ],
      table: {
        columns: [
          { key: 'doctor', label: '醫師' },
          { key: 'appointments', label: '預約數', numeric: true },
          { key: 'noShow', label: '未到', numeric: true },
          { key: 'noShowRate', label: '未到率', numeric: true },
          { key: 'visits', label: '完成就診', numeric: true },
        ],
        rows: doctorIds.map((id) => {
          const appts = appointments.filter((a) => a.doctorId === id);
          const pastAppts = past.filter((a) => a.doctorId === id);
          const ns = appts.filter((a) => a.status === 'NO_SHOW').length;
          return {
            doctor: names.get(id) ?? '—',
            appointments: appts.length,
            noShow: ns,
            noShowRate: pct(ns, pastAppts.length),
            visits: visits.filter((v) => v.doctorId === id && v.status === 'COMPLETED').length,
          };
        }),
      },
      series: [
        { label: '預約', points: days.map((d) => ({ date: d, value: apptByDay.get(d) ?? 0 })) },
        { label: '就診', points: days.map((d) => ({ date: d, value: visitByDay.get(d) ?? 0 })) },
      ],
    };
  }

  // ── 療程 ───────────────────────────────────────────────────────────
  private async packages(tx: TenantTx, c: Ctx): Promise<ReportResult> {
    const [sold, usages, active] = await Promise.all([
      tx.patientPackage.findMany({
        where: { purchasedOn: { gte: dbDate(c.q.from), lte: dbDate(c.q.to) } },
        select: { name: true, price: true },
      }),
      tx.packageUsage.findMany({
        where: { createdAt: { gte: c.from, lt: c.to } },
        select: { quantity: true, package: { select: { name: true } } },
      }),
      // 未到期且尚有堂數的療程 = 預收款（已收錢、尚未提供服務）
      tx.patientPackage.findMany({
        where: { expiresOn: { gte: dbDate(c.today) } },
        select: {
          name: true,
          price: true,
          totalSessions: true,
          usages: { select: { quantity: true } },
        },
      }),
    ]);
    const byName = new Map<
      string,
      { sold: number; revenue: number; deducted: number; outstanding: number; liability: number }
    >();
    const row = (name: string) => {
      let r = byName.get(name);
      if (!r)
        byName.set(name, (r = { sold: 0, revenue: 0, deducted: 0, outstanding: 0, liability: 0 }));
      return r;
    };
    for (const p of sold) {
      row(p.name).sold += 1;
      row(p.name).revenue += p.price;
    }
    for (const u of usages) row(u.package.name).deducted += u.quantity;
    for (const p of active) {
      const remaining = p.totalSessions - p.usages.reduce((s, u) => s + u.quantity, 0);
      if (remaining <= 0) continue;
      row(p.name).outstanding += remaining;
      row(p.name).liability += (p.price / p.totalSessions) * remaining;
    }
    const totals = [...byName.values()].reduce(
      (t, r) => ({
        sold: t.sold + r.sold,
        revenue: t.revenue + r.revenue,
        deducted: t.deducted + r.deducted,
        outstanding: t.outstanding + r.outstanding,
        liability: t.liability + r.liability,
      }),
      { sold: 0, revenue: 0, deducted: 0, outstanding: 0, liability: 0 },
    );
    return {
      type: 'packages',
      from: c.q.from,
      to: c.q.to,
      scope: 'clinic',
      summary: [
        { label: '售出療程', value: String(totals.sold) },
        { label: '療程營收', value: money(totals.revenue) },
        { label: '扣堂數', value: String(totals.deducted), hint: '已扣除沖銷' },
        { label: '未使用堂數', value: String(totals.outstanding), hint: '截至今天' },
        { label: '預收款餘額', value: money(totals.liability), hint: '未使用堂數 × 單堂價格' },
      ],
      table: {
        columns: [
          { key: 'name', label: '療程' },
          { key: 'sold', label: '售出', numeric: true },
          { key: 'revenue', label: '營收', numeric: true },
          { key: 'deducted', label: '扣堂', numeric: true },
          { key: 'outstanding', label: '未使用堂數', numeric: true },
          { key: 'liability', label: '預收款餘額', numeric: true },
        ],
        rows: [...byName.entries()].map(([name, r]) => ({
          name,
          sold: r.sold,
          revenue: money(r.revenue),
          deducted: r.deducted,
          outstanding: r.outstanding,
          liability: money(r.liability),
        })),
      },
    };
  }

  // ── 回診率 ─────────────────────────────────────────────────────────
  private async retention(tx: TenantTx, c: Ctx): Promise<ReportResult> {
    // 起點：期間內每位病患第一次完成的就診；之後 N 天內再次完成就診 = 回診
    const visits = await tx.visit.findMany({
      where: {
        status: 'COMPLETED',
        visitDate: { gte: dbDate(c.q.from), lte: dbDate(addDays(c.q.to, 90)) },
      },
      select: { patientId: true, visitDate: true },
      orderBy: { visitDate: 'asc' },
    });
    const firstEver = await tx.visit.groupBy({
      by: ['patientId'],
      where: { status: 'COMPLETED' },
      _min: { visitDate: true },
    });
    const firstDay = new Map(
      firstEver.map((f) => [f.patientId, f._min.visitDate ? isoDay(f._min.visitDate) : null]),
    );
    const byPatient = new Map<string, string[]>();
    for (const v of visits) {
      const list = byPatient.get(v.patientId) ?? [];
      list.push(isoDay(v.visitDate));
      byPatient.set(v.patientId, list);
    }
    const cohort = [...byPatient.entries()]
      .map(([patientId, days]) => ({ patientId, index: days.find((d) => d <= c.q.to)!, days }))
      .filter((p) => p.index);
    const newPatients = cohort.filter((p) => firstDay.get(p.patientId) === p.index).length;
    const windows = [30, 60, 90].map((n) => {
      // 觀察期還沒結束的病患不算進分母，避免低估
      const eligible = cohort.filter((p) => diffDays(p.index, c.today) >= n);
      const returned = eligible.filter((p) =>
        p.days.some((d) => d > p.index && diffDays(p.index, d) <= n),
      );
      return { n, eligible: eligible.length, returned: returned.length };
    });
    return {
      type: 'retention',
      from: c.q.from,
      to: c.q.to,
      scope: 'clinic',
      summary: [
        { label: '就診病患', value: String(cohort.length), hint: `新病患 ${newPatients} 位` },
        ...windows.map((w) => ({
          label: `${w.n} 天回診率`,
          value: pct(w.returned, w.eligible),
          hint: `${w.returned} / ${w.eligible}`,
        })),
      ],
      table: {
        columns: [
          { key: 'window', label: '觀察期' },
          { key: 'eligible', label: '可觀察病患', numeric: true },
          { key: 'returned', label: '有回診', numeric: true },
          { key: 'rate', label: '回診率', numeric: true },
        ],
        rows: windows.map((w) => ({
          window: `${w.n} 天`,
          eligible: w.eligible,
          returned: w.returned,
          rate: pct(w.returned, w.eligible),
        })),
      },
    };
  }

  // ── 診後追蹤 ───────────────────────────────────────────────────────
  private async followUps(tx: TenantTx, c: Ctx): Promise<ReportResult> {
    const tasks = await tx.followUpTask.findMany({
      where: { dueDate: { gte: dbDate(c.q.from), lte: dbDate(c.q.to) } },
      select: { status: true, dueDate: true, assigneeId: true, source: true },
    });
    const due = tasks.filter((t) => isoDay(t.dueDate) <= c.today);
    const done = due.filter((t) => t.status === 'DONE').length;
    const skipped = due.filter((t) => t.status === 'SKIPPED').length;
    const overdue = due.filter((t) => t.status === 'OPEN' && isoDay(t.dueDate) < c.today).length;
    const assigneeIds = [...new Set(tasks.map((t) => t.assigneeId))];
    const names = new Map(
      (
        await this.prisma.staff.findMany({
          where: { id: { in: assigneeIds.filter((v): v is string => !!v) } },
          select: { id: true, name: true },
        })
      ).map((s) => [s.id, s.name]),
    );
    return {
      type: 'follow-ups',
      from: c.q.from,
      to: c.q.to,
      scope: 'clinic',
      summary: [
        { label: '應完成任務', value: String(due.length), hint: '到期日在今天以前' },
        { label: '完成率', value: pct(done, due.length), hint: `${done} 筆完成` },
        { label: '略過', value: String(skipped) },
        { label: '逾期未處理', value: String(overdue) },
        { label: '即將到期', value: String(tasks.length - due.length), hint: '期間內、今天以後' },
      ],
      table: {
        columns: [
          { key: 'assignee', label: '負責人' },
          { key: 'due', label: '應完成', numeric: true },
          { key: 'done', label: '完成', numeric: true },
          { key: 'skipped', label: '略過', numeric: true },
          { key: 'overdue', label: '逾期', numeric: true },
          { key: 'rate', label: '完成率', numeric: true },
        ],
        rows: assigneeIds.map((id) => {
          const mine = due.filter((t) => t.assigneeId === id);
          const d = mine.filter((t) => t.status === 'DONE').length;
          return {
            assignee: id ? (names.get(id) ?? '—') : '未指派',
            due: mine.length,
            done: d,
            skipped: mine.filter((t) => t.status === 'SKIPPED').length,
            overdue: mine.filter((t) => t.status === 'OPEN' && isoDay(t.dueDate) < c.today).length,
            rate: pct(d, mine.length),
          };
        }),
      },
    };
  }
}

interface Ctx {
  auth: AuthContext;
  q: ReportQuery;
  from: Date;
  to: Date;
  tz: string;
  today: string;
}

/** CSV：含 UTF-8 BOM（Excel 才能正確顯示中文），欄位以引號包住 */
export function toCsv(r: ReportResult): string {
  const esc = (v: unknown) => `"${String(v ?? '').replaceAll('"', '""')}"`;
  const lines = [
    r.table.columns.map((c) => esc(c.label)).join(','),
    ...r.table.rows.map((row) => r.table.columns.map((c) => esc(row[c.key])).join(',')),
  ];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
