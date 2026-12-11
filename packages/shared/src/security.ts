import { z } from 'zod';
import type { AlertChannel, AlertNotificationStatus } from './alert-notify';

// ════════════════════════════════════════════════════════════════════
// 異常存取告警
// ════════════════════════════════════════════════════════════════════

export const SECURITY_ALERT_KINDS = [
  'BULK_PATIENT_ACCESS',
  'AFTER_HOURS_ACCESS',
  'REPEATED_DENIED',
  'ACCOUNT_LOCKED',
] as const;
export type SecurityAlertKind = (typeof SECURITY_ALERT_KINDS)[number];

export const SECURITY_ALERT_STATUSES = ['OPEN', 'ACKNOWLEDGED'] as const;
export type SecurityAlertStatus = (typeof SECURITY_ALERT_STATUSES)[number];

/** 偵測以固定 15 分鐘為一段 */
export const SECURITY_ALERT_WINDOW_MINUTES = 15;

/** 觸發門檻（同一位員工、同一段時間內） */
export const SECURITY_ALERT_THRESHOLDS = {
  /** 查看不同病患數 */
  bulkPatients: 30,
  /** 深夜查看不同病患數 */
  afterHoursPatients: 5,
  /** 被權限拒絕次數 */
  denied: 10,
} as const;

/** 深夜時段（診所當地時間，22:00 到隔天 06:00） */
export const AFTER_HOURS = { fromHour: 22, toHour: 6 } as const;

/**
 * 「存取病患資料」的判定：員工操作且稽核紀錄帶有病患 ID（讀取與修改都算）。
 * 以 API 金鑰呼叫的介接系統另以來源 IP 與速率限制管理，不列入。
 */
export const SECURITY_ALERT_KIND_LABELS: Record<SecurityAlertKind, string> = {
  BULK_PATIENT_ACCESS: '短時間查看大量病患',
  AFTER_HOURS_ACCESS: '深夜查看病患資料',
  REPEATED_DENIED: '多次嘗試無權限的操作',
  ACCOUNT_LOCKED: '帳號因登入失敗被鎖定',
};

export function securityAlertSummary(kind: SecurityAlertKind, count: number): string {
  const m = SECURITY_ALERT_WINDOW_MINUTES;
  switch (kind) {
    case 'BULK_PATIENT_ACCESS':
      return `${m} 分鐘內查看了 ${count} 位不同病患的資料`;
    case 'AFTER_HOURS_ACCESS':
      return `在深夜（${AFTER_HOURS.fromHour}:00–0${AFTER_HOURS.toHour}:00）查看了 ${count} 位病患的資料`;
    case 'REPEATED_DENIED':
      return `${m} 分鐘內有 ${count} 次操作因權限不足被拒絕`;
    case 'ACCOUNT_LOCKED':
      return `連續輸入錯誤密碼或驗證碼，帳號被暫時鎖定（${count} 次）`;
  }
}

export interface SecurityAlertItem {
  id: string;
  kind: SecurityAlertKind;
  status: SecurityAlertStatus;
  actor: { id: string; name: string; role: string | null };
  windowStart: string;
  windowEnd: string;
  count: number;
  summary: string;
  /** 不含個資：動作種類、IP */
  details: { actions?: Record<string, number>; ips?: string[] } | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  note: string | null;
  createdAt: string;
  /** 這筆告警的通知狀態（Email、Webhook 各一筆） */
  notifications: { channel: AlertChannel; status: AlertNotificationStatus }[];
}

export const securityAlertQuerySchema = z.object({
  status: z.enum(SECURITY_ALERT_STATUSES).optional(),
});

export const securityAlertAckSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
export type SecurityAlertAckInput = z.input<typeof securityAlertAckSchema>;

// ════════════════════════════════════════════════════════════════════
// 速率限制
// ════════════════════════════════════════════════════════════════════

/** 每把 API 金鑰每分鐘可呼叫次數 */
export const API_KEY_RATE_LIMIT_PER_MINUTE = 120;
/** 登入 API：同一個 IP 每 15 分鐘最多嘗試次數（帳號鎖定之外的第二道防線，擋住換帳號猜密碼） */
export const LOGIN_RATE_LIMIT = { max: 30, windowMinutes: 15 } as const;

// ════════════════════════════════════════════════════════════════════
// API 金鑰來源 IP 限制
// ════════════════════════════════════════════════════════════════════

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function isIpv6(value: string): boolean {
  let addr = value;
  // 結尾可以是內嵌的 IPv4（例如 ::ffff:192.0.2.1）
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  let tailGroups = 0;
  if (tail.includes('.')) {
    if (!IPV4.test(tail)) return false;
    addr = addr.slice(0, lastColon + 1) + '0';
    tailGroups = 1; // IPv4 佔兩組，下面已算一組
  }
  const halves = addr.split('::');
  if (halves.length > 2) return false;
  const groups = (part: string) => (part === '' ? [] : part.split(':'));
  const all = halves.flatMap(groups);
  if (!all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return false;
  const total = all.length + tailGroups;
  return halves.length === 2 ? total <= 7 : total === 8;
}

/** IPv4、IPv6 或 CIDR 網段（例如 203.0.113.10、203.0.113.0/24、2001:db8::/32） */
export function isIpOrCidr(value: string): boolean {
  const [addr, prefix, extra] = value.split('/');
  if (extra !== undefined || !addr) return false;
  const v4 = IPV4.test(addr);
  const v6 = !v4 && isIpv6(addr);
  if (!v4 && !v6) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (v4 ? 32 : 128);
}

export const API_KEY_MAX_ALLOWED_IPS = 20;

export const apiKeyAllowedIpsSchema = z
  .array(z.string().trim())
  .transform((list) => [...new Set(list.filter(Boolean))])
  .pipe(
    z
      .array(
        z
          .string()
          .refine(isIpOrCidr, { message: 'IP 格式不正確（例如 203.0.113.10 或 203.0.113.0/24）' }),
      )
      .max(API_KEY_MAX_ALLOWED_IPS, `最多 ${API_KEY_MAX_ALLOWED_IPS} 筆`),
  );

export const apiKeyUpdateSchema = z.object({
  allowedIps: apiKeyAllowedIpsSchema,
});
export type ApiKeyUpdateInput = z.input<typeof apiKeyUpdateSchema>;
