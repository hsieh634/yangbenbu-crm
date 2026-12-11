import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { Prisma, PrismaClient, SecurityAlert } from '@prisma/client';
import {
  SECURITY_ALERT_KIND_LABELS,
  type WebhookKind,
  securityAlertSummary,
  urlHost,
  webhookKind,
} from '@yangbenbu/shared';
import { decryptField } from './field-crypto';
import { type TenantTx, withTenant } from './tenant';

/**
 * 安全告警通知（Email／Webhook）。
 * - 偵測到「新」告警時寫入佇列（同一筆告警次數增加不會重複通知）
 * - Worker 每分鐘送出：失敗退避重試，示範模式只記錄為「模擬送出」
 * - 內容只有告警種類、員工姓名、時段、次數與來源 IP，不含任何病患資料
 */

export function defaultAppUrl(): string {
  return (
    process.env.PUBLIC_APP_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    'http://localhost:3100'
  ).replace(/\/$/, '');
}

type ClinicForNotify = {
  id: string;
  name: string;
  timezone: string;
  alertEmails: string[];
  alertWebhookUrlEnc: string | null;
};

function localTime(d: Date, tz: string, withDate: boolean): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const time = `${parts.hour}:${parts.minute}`;
  return withDate ? `${parts.month}/${parts.day} ${time}` : time;
}

export function alertNotificationContent(
  alert: Pick<SecurityAlert, 'kind' | 'count' | 'windowStart' | 'windowEnd' | 'details'>,
  actorName: string,
  clinic: { name: string; timezone: string },
  appUrl = defaultAppUrl(),
): { subject: string; body: string } {
  const ips = (alert.details as { ips?: string[] } | null)?.ips ?? [];
  const lines = [
    `${actorName}${securityAlertSummary(alert.kind, alert.count)}。`,
    `時段：${localTime(alert.windowStart, clinic.timezone, true)}–${localTime(alert.windowEnd, clinic.timezone, false)}`,
    ...(ips.length ? [`來源 IP：${ips.join('、')}`] : []),
    `請到養本簿後台「安全告警」查看與確認：${appUrl}/security-alerts`,
  ];
  return {
    subject: `【安全告警】${clinic.name}：${SECURITY_ALERT_KIND_LABELS[alert.kind]}`,
    body: lines.join('\n'),
  };
}

export function testNotificationContent(
  clinic: { name: string },
  appUrl = defaultAppUrl(),
): { subject: string; body: string } {
  return {
    subject: `【測試】${clinic.name} 安全告警通知`,
    body: `這是測試通知，代表設定正確。之後偵測到異常存取時，會用同樣的方式通知您。\n安全告警頁面：${appUrl}/security-alerts`,
  };
}

/** 依診所目前的設定建立通知（Email 一筆、Webhook 一筆），回傳建立的筆數 */
export async function enqueueAlertNotifications(
  tx: TenantTx,
  clinic: ClinicForNotify,
  content: { subject: string; body: string },
  alertId: string | null,
): Promise<number> {
  const rows: Prisma.AlertNotificationCreateManyInput[] = [];
  if (clinic.alertEmails.length)
    rows.push({ channel: 'EMAIL', target: clinic.alertEmails.join(', '), alertId, ...content });
  if (clinic.alertWebhookUrlEnc) {
    const host = urlHost(decryptField(clinic.alertWebhookUrlEnc)) ?? 'webhook';
    rows.push({ channel: 'WEBHOOK', target: host, alertId, ...content });
  }
  if (!rows.length) return 0;
  await tx.alertNotification.createMany({
    data: rows.map((r) => ({ ...r, clinicId: clinic.id })),
  });
  return rows.length;
}

/** 新告警建立後呼叫：查出員工姓名與診所設定，寫入通知佇列 */
export async function notifyNewAlert(
  tx: TenantTx,
  alert: SecurityAlert,
  appUrl?: string,
): Promise<number> {
  const clinic = await tx.clinic.findUniqueOrThrow({ where: { id: alert.clinicId } });
  if (!clinic.alertEmails.length && !clinic.alertWebhookUrlEnc) return 0;
  const actor = await tx.staff.findUnique({
    where: { id: alert.actorStaffId },
    select: { name: true },
  });
  return enqueueAlertNotifications(
    tx,
    clinic,
    alertNotificationContent(alert, actor?.name ?? '（已刪除的員工）', clinic, appUrl),
    alert.id,
  );
}

// ── Webhook 內容 ─────────────────────────────────────────────────────

export function webhookPayload(
  kind: WebhookKind,
  m: { subject: string; body: string; alertId: string | null },
  clinicName: string,
): Record<string, unknown> {
  const text = `${m.subject}\n${m.body}`;
  switch (kind) {
    case 'SLACK':
    case 'GOOGLE_CHAT':
      return { text };
    case 'DISCORD':
      return { content: text.slice(0, 2000) };
    case 'GENERIC':
      return {
        event: m.alertId ? 'security_alert' : 'test',
        clinic: clinicName,
        alertId: m.alertId,
        subject: m.subject,
        text,
      };
  }
}

// ── 不允許送到內部網路（SSRF 防護） ──────────────────────────────────

const PRIVATE_RANGES = (() => {
  const list = new BlockList();
  for (const [net, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ] as const)
    list.addSubnet(net, prefix, 'ipv4');
  list.addAddress('::', 'ipv6');
  list.addAddress('::1', 'ipv6');
  list.addSubnet('fc00::', 7, 'ipv6');
  list.addSubnet('fe80::', 10, 'ipv6');
  list.addSubnet('ff00::', 8, 'ipv6');
  return list;
})();

export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  const addr = mapped ?? ip;
  const family = isIP(addr);
  if (!family) return true;
  return PRIVATE_RANGES.check(addr, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Webhook 網址由管理者輸入，送出前確認目的地是公開網路，避免被拿來探測或攻擊伺服器所在的內網
 * （雲端主機的 metadata 服務、資料庫等）。私有網路部署（例如診所內部的通訊系統）可用
 * ALERT_WEBHOOK_ALLOW_PRIVATE=true 關閉這項檢查。
 */
export async function assertPublicDestination(url: string): Promise<void> {
  const host = urlHost(url)?.replace(/^\[|\]$/g, '');
  if (!host) throw new WebhookBlockedError('網址格式不正確');
  const addresses = isIP(host)
    ? [host]
    : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  if (!addresses.length || addresses.some(isPrivateAddress))
    throw new WebhookBlockedError('不允許傳送到內部網路位址');
}

export class WebhookBlockedError extends Error {}

// ── 發送 ─────────────────────────────────────────────────────────────

const BATCH = 50;
export const ALERT_NOTIFY_MAX_ATTEMPTS = 5;
/** 重試間隔（分鐘） */
const BACKOFF_MIN = [1, 5, 15, 60];

export interface AlertDispatchOptions {
  /** 示範站：只記錄為「模擬送出」 */
  demo: boolean;
  /** 寄信函式（Worker 以 SMTP_URL 建立）；沒有提供時 Email 通知標記為略過 */
  sendMail?: (m: { to: string[]; subject: string; text: string }) => Promise<void>;
  /** 允許 Webhook 送到內部網路（私有部署、測試） */
  allowPrivateNetwork?: boolean;
  now?: Date;
  /** 只處理指定診所（測試用） */
  clinicId?: string;
}

export type AlertDispatchTotals = Record<
  'sent' | 'simulated' | 'skipped' | 'retry' | 'failed',
  number
>;

type Outcome =
  | { status: 'SENT' }
  | { status: 'SKIPPED'; error: string }
  | { status: 'FAILED'; error: string }
  | { status: 'RETRY'; error: string };

async function sendWebhook(url: string, payload: unknown, allowPrivate: boolean): Promise<Outcome> {
  try {
    if (!allowPrivate) await assertPublicDestination(url);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'yangbenbu-alerts/1.0' },
      body: JSON.stringify(payload),
      // 不跟隨轉址：避免被轉到內部網路
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { status: 'SENT' };
    const error = `HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`.trim();
    if (res.status === 429 || res.status >= 500) return { status: 'RETRY', error };
    return { status: 'FAILED', error };
  } catch (err) {
    if (err instanceof WebhookBlockedError) return { status: 'FAILED', error: err.message };
    return { status: 'RETRY', error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 送出到期的告警通知。HTTP／SMTP 呼叫不在資料庫交易內進行。
 * Webhook 網址在送出時才解密讀取：管理者改了網址，尚未送出的通知會送到新網址。
 */
export async function dispatchAlertNotifications(
  prisma: PrismaClient,
  opts: AlertDispatchOptions,
): Promise<AlertDispatchTotals> {
  const now = opts.now ?? new Date();
  const totals: AlertDispatchTotals = { sent: 0, simulated: 0, skipped: 0, retry: 0, failed: 0 };
  const clinics = await prisma.clinic.findMany({
    where: opts.clinicId ? { id: opts.clinicId } : undefined,
  });

  for (const clinic of clinics) {
    const batch = await withTenant(prisma, clinic.id, (tx) =>
      tx.alertNotification.findMany({
        where: { status: 'QUEUED', nextAttemptAt: { lte: now } },
        orderBy: { createdAt: 'asc' },
        take: BATCH,
      }),
    );
    for (const m of batch) {
      const update = (data: Prisma.AlertNotificationUpdateInput) =>
        withTenant(prisma, clinic.id, (tx) =>
          tx.alertNotification.update({ where: { id: m.id }, data }),
        );
      if (opts.demo) {
        await update({ status: 'SIMULATED', sentAt: now });
        totals.simulated++;
        continue;
      }

      let outcome: Outcome;
      if (m.channel === 'EMAIL') {
        if (!opts.sendMail) {
          outcome = { status: 'SKIPPED', error: '伺服器尚未設定寄信（SMTP_URL）' };
        } else {
          try {
            await opts.sendMail({
              to: m.target.split(/,\s*/).filter(Boolean),
              subject: m.subject,
              text: m.body,
            });
            outcome = { status: 'SENT' };
          } catch (err) {
            outcome = { status: 'RETRY', error: err instanceof Error ? err.message : String(err) };
          }
        }
      } else if (!clinic.alertWebhookUrlEnc) {
        outcome = { status: 'SKIPPED', error: 'Webhook 已移除' };
      } else {
        const url = decryptField(clinic.alertWebhookUrlEnc);
        outcome = await sendWebhook(
          url,
          webhookPayload(webhookKind(url), m, clinic.name),
          opts.allowPrivateNetwork ?? false,
        );
      }

      const attempts = m.attempts + 1;
      if (outcome.status === 'SENT') {
        await update({ status: 'SENT', attempts, sentAt: now, lastError: null });
        totals.sent++;
      } else if (outcome.status === 'SKIPPED') {
        await update({ status: 'SKIPPED', lastError: outcome.error });
        totals.skipped++;
      } else if (outcome.status === 'RETRY' && attempts < ALERT_NOTIFY_MAX_ATTEMPTS) {
        const wait = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)]!;
        await update({
          attempts,
          lastError: outcome.error,
          nextAttemptAt: new Date(now.getTime() + wait * 60_000),
        });
        totals.retry++;
      } else {
        await update({ status: 'FAILED', attempts, lastError: outcome.error });
        totals.failed++;
      }
    }
  }
  return totals;
}
