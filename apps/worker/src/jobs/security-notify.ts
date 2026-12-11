import { dispatchAlertNotifications } from '@yangbenbu/db';
import { createTransport } from 'nodemailer';
import type { JobDefinition } from './types';

/** 寄信：SMTP_URL 例如 smtps://帳號:密碼@smtp.example.com:465；未設定時 Email 通知標記為略過 */
function mailer() {
  const url = process.env.SMTP_URL;
  if (!url) return undefined;
  const transport = createTransport(url);
  const from = process.env.ALERT_EMAIL_FROM || '養本簿安全告警 <no-reply@localhost>';
  return async (m: { to: string[]; subject: string; text: string }) => {
    await transport.sendMail({ from, to: m.to, subject: m.subject, text: m.text });
  };
}

/**
 * 送出安全告警通知（Email、Webhook）。告警由 security.scan 產生並寫入佇列。
 * 失敗退避重試；示範模式只記錄為「模擬送出」。
 */
export const securityNotify: JobDefinition = {
  name: 'security.notify',
  cron: '* * * * *',
  async handler({ prisma, log }) {
    const totals = await dispatchAlertNotifications(prisma, {
      demo: process.env.DEMO_MODE === 'true',
      sendMail: mailer(),
      allowPrivateNetwork: process.env.ALERT_WEBHOOK_ALLOW_PRIVATE === 'true',
    });
    if (Object.values(totals).some(Boolean)) log('安全告警通知', totals);
  },
};
