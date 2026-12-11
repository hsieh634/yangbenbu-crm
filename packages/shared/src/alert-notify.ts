import { z } from 'zod';

// ════════════════════════════════════════════════════════════════════
// 安全告警通知（Email／Webhook）
// ════════════════════════════════════════════════════════════════════

export const ALERT_CHANNELS = ['EMAIL', 'WEBHOOK'] as const;
export type AlertChannel = (typeof ALERT_CHANNELS)[number];
export const ALERT_CHANNEL_LABELS: Record<AlertChannel, string> = {
  EMAIL: 'Email',
  WEBHOOK: 'Webhook',
};

export const ALERT_NOTIFY_MAX_EMAILS = 5;
/** 「傳送測試通知」的間隔（秒），避免連按灌爆對方的頻道 */
export const ALERT_TEST_COOLDOWN_SECONDS = 30;

/** Webhook 依網址判斷要送哪一種格式 */
export const WEBHOOK_KINDS = ['SLACK', 'DISCORD', 'GOOGLE_CHAT', 'GENERIC'] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];
export const WEBHOOK_KIND_LABELS: Record<WebhookKind, string> = {
  SLACK: 'Slack',
  DISCORD: 'Discord',
  GOOGLE_CHAT: 'Google Chat',
  GENERIC: '自訂 Webhook',
};

/** 取出網址的主機名稱（不含路徑：Webhook 網址的路徑通常就是金鑰，不能顯示或寫入紀錄） */
export function urlHost(url: string): string | null {
  const host = /^https?:\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(url)?.[1];
  return host ? host.toLowerCase() : null;
}

export function webhookKind(url: string): WebhookKind {
  const host = urlHost(url) ?? '';
  if (host === 'hooks.slack.com') return 'SLACK';
  if (/(^|\.)discord(app)?\.com$/.test(host) && /\/api\/webhooks\//.test(url)) return 'DISCORD';
  if (host === 'chat.googleapis.com') return 'GOOGLE_CHAT';
  return 'GENERIC';
}

export const alertWebhookUrlSchema = z
  .string()
  .trim()
  .max(500, '網址太長')
  .refine((v) => /^https:\/\/[^\s]+$/i.test(v) && !!urlHost(v), {
    message: 'Webhook 網址必須是 https:// 開頭的完整網址',
  });

export const alertNotifySettingsSchema = z.object({
  emails: z
    .array(z.string().trim())
    .transform((list) => [...new Set(list.filter(Boolean).map((e) => e.toLowerCase()))])
    .pipe(
      z
        .array(z.email('Email 格式不正確'))
        .max(ALERT_NOTIFY_MAX_EMAILS, `最多 ${ALERT_NOTIFY_MAX_EMAILS} 個 Email`),
    ),
  /** 不傳：維持原設定；空字串：移除；網址：更新 */
  webhookUrl: z.union([z.literal(''), alertWebhookUrlSchema]).optional(),
});
export type AlertNotifySettingsInput = z.input<typeof alertNotifySettingsSchema>;

export interface AlertNotifySettings {
  emails: string[];
  /** Webhook 只回傳主機與格式，網址本身只寫不讀 */
  webhook: { host: string; kind: WebhookKind } | null;
  /** 伺服器是否設定了寄信（SMTP_URL）；沒有時 Email 通知會略過 */
  emailServerConfigured: boolean;
  /** 示範站：通知只記錄、不真的送出 */
  simulated: boolean;
}

export type AlertNotificationStatus = 'QUEUED' | 'SENT' | 'SIMULATED' | 'FAILED' | 'SKIPPED';
export const ALERT_NOTIFICATION_STATUS_LABELS: Record<AlertNotificationStatus, string> = {
  QUEUED: '等待送出',
  SENT: '已送出',
  SIMULATED: '模擬送出',
  FAILED: '送出失敗',
  SKIPPED: '略過',
};

export interface AlertNotificationItem {
  id: string;
  alertId: string | null;
  channel: AlertChannel;
  target: string;
  subject: string;
  status: AlertNotificationStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

export const alertNotificationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
