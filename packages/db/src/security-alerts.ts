import {
  AFTER_HOURS,
  SECURITY_ALERT_THRESHOLDS,
  SECURITY_ALERT_WINDOW_MINUTES,
  type SecurityAlertKind,
} from '@yangbenbu/shared';
import { Prisma } from '@prisma/client';
import { notifyNewAlert } from './alert-notifications';
import type { TenantTx } from './tenant';

const WINDOW_MS = SECURITY_ALERT_WINDOW_MINUTES * 60_000;

export function alertWindowStart(at: Date): Date {
  return new Date(Math.floor(at.getTime() / WINDOW_MS) * WINDOW_MS);
}

interface Finding {
  kind: SecurityAlertKind;
  actorStaffId: string;
  count: number;
  ips: string[];
}

/** 員工以登入身分存取病患資料（API 金鑰呼叫不列入） */
const STAFF_PATIENT_ACCESS = Prisma.sql`
  actor_staff_id IS NOT NULL
  AND patient_id IS NOT NULL
  AND outcome = 'SUCCESS'
  AND NOT COALESCE(jsonb_exists(metadata, 'apiKey'), false)`;

async function findInWindow(
  tx: TenantTx,
  start: Date,
  end: Date,
  timezone: string,
): Promise<Finding[]> {
  const t = SECURITY_ALERT_THRESHOLDS;
  const range = Prisma.sql`created_at >= ${start} AND created_at < ${end}`;
  const localHour = Prisma.sql`extract(hour FROM (created_at AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})`;

  type Row = { actor: string; n: number; ips: (string | null)[] };
  const [bulk, afterHours, denied, locked] = await Promise.all([
    tx.$queryRaw<Row[]>`
      SELECT actor_staff_id::text AS actor, count(DISTINCT patient_id)::int AS n, array_agg(DISTINCT ip) AS ips
      FROM audit_log WHERE ${range} AND ${STAFF_PATIENT_ACCESS}
      GROUP BY actor_staff_id HAVING count(DISTINCT patient_id) >= ${t.bulkPatients}`,
    tx.$queryRaw<Row[]>`
      SELECT actor_staff_id::text AS actor, count(DISTINCT patient_id)::int AS n, array_agg(DISTINCT ip) AS ips
      FROM audit_log WHERE ${range} AND ${STAFF_PATIENT_ACCESS}
        AND (${localHour} >= ${AFTER_HOURS.fromHour} OR ${localHour} < ${AFTER_HOURS.toHour})
      GROUP BY actor_staff_id HAVING count(DISTINCT patient_id) >= ${t.afterHoursPatients}`,
    tx.$queryRaw<Row[]>`
      SELECT actor_staff_id::text AS actor, count(*)::int AS n, array_agg(DISTINCT ip) AS ips
      FROM audit_log WHERE ${range} AND action = 'access.denied' AND actor_staff_id IS NOT NULL
      GROUP BY actor_staff_id HAVING count(*) >= ${t.denied}`,
    tx.$queryRaw<Row[]>`
      SELECT actor_staff_id::text AS actor, count(*)::int AS n, array_agg(DISTINCT ip) AS ips
      FROM audit_log WHERE ${range} AND action = 'auth.account_locked' AND actor_staff_id IS NOT NULL
      GROUP BY actor_staff_id`,
  ]);

  const toFindings = (kind: SecurityAlertKind, rows: Row[]): Finding[] =>
    rows.map((r) => ({
      kind,
      actorStaffId: r.actor,
      count: r.n,
      ips: r.ips.filter((ip): ip is string => !!ip).slice(0, 10),
    }));
  return [
    ...toFindings('BULK_PATIENT_ACCESS', bulk),
    ...toFindings('AFTER_HOURS_ACCESS', afterHours),
    ...toFindings('REPEATED_DENIED', denied),
    ...toFindings('ACCOUNT_LOCKED', locked),
  ];
}

/** 觸發的動作種類與次數（只有動作名稱，不含病患資料） */
async function actionBreakdown(
  tx: TenantTx,
  f: Finding,
  start: Date,
  end: Date,
): Promise<Record<string, number>> {
  const rows = await tx.$queryRaw<{ action: string; n: number }[]>`
    SELECT action, count(*)::int AS n FROM audit_log
    WHERE created_at >= ${start} AND created_at < ${end} AND actor_staff_id = ${f.actorStaffId}::uuid
      AND (patient_id IS NOT NULL OR action IN ('access.denied', 'auth.account_locked'))
    GROUP BY action ORDER BY n DESC LIMIT 10`;
  return Object.fromEntries(rows.map((r) => [r.action, r.n]));
}

/**
 * 掃描目前與上一段時間（各 15 分鐘）的稽核紀錄，產生或更新異常存取告警。
 * 同一員工、同一時段、同一種告警只有一筆，重複執行只會更新次數（不會重複通知）。
 * 新告警依診所設定寫入 Email／Webhook 通知佇列。
 * 必須在該診所的租戶交易內呼叫。
 */
export async function detectSecurityAlerts(
  tx: TenantTx,
  clinicId: string,
  opts: { now?: Date; timezone?: string; appUrl?: string } = {},
): Promise<{ created: number; updated: number }> {
  const now = opts.now ?? new Date();
  const timezone = opts.timezone ?? 'Asia/Taipei';
  const current = alertWindowStart(now);
  const windows = [new Date(current.getTime() - WINDOW_MS), current];

  let created = 0;
  let updated = 0;
  for (const start of windows) {
    const end = new Date(start.getTime() + WINDOW_MS);
    for (const f of await findInWindow(tx, start, end, timezone)) {
      const details = { actions: await actionBreakdown(tx, f, start, end), ips: f.ips };
      const key = {
        clinicId_kind_actorStaffId_windowStart: {
          clinicId,
          kind: f.kind,
          actorStaffId: f.actorStaffId,
          windowStart: start,
        },
      };
      const existing = await tx.securityAlert.findUnique({ where: key, select: { count: true } });
      if (!existing) {
        const alert = await tx.securityAlert.create({
          data: {
            clinicId,
            kind: f.kind,
            actorStaffId: f.actorStaffId,
            windowStart: start,
            windowEnd: end,
            count: f.count,
            details,
          },
        });
        // 新告警才通知；同一筆告警次數增加只更新，不重複通知
        await notifyNewAlert(tx, alert, opts.appUrl);
        created++;
      } else if (f.count > existing.count) {
        await tx.securityAlert.update({ where: key, data: { count: f.count, details } });
        updated++;
      }
    }
  }
  return { created, updated };
}
