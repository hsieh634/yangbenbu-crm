import { decryptField, patientLink, withTenant } from '@yangbenbu/db';
import type { JobDefinition } from './types';

const BATCH = 50;
const MAX_ATTEMPTS = 5;
/** 重試間隔（分鐘）：第 1 次失敗後 1 分鐘、再來 5、15、60 分鐘 */
const BACKOFF_MIN = [1, 5, 15, 60];

/**
 * 送出 LINE 推播佇列。
 * - 每則訊息以自己的 ID 作為 X-Line-Retry-Key：網路逾時重送時，LINE 只會送出一次
 * - 429／5xx／網路錯誤：退避重試，最多 5 次；其他 4xx（例如對方已封鎖）直接標記失敗
 * - 示範模式或診所尚未設定 Channel access token：不呼叫 LINE，標記為「模擬送出」，訊息紀錄仍看得到內容
 * HTTP 呼叫不在資料庫交易內進行，避免長交易。
 */
export const lineDispatch: JobDefinition = {
  name: 'line.dispatch',
  cron: '* * * * *',
  async handler({ prisma, log }) {
    const demo = process.env.DEMO_MODE === 'true';
    const appUrl =
      process.env.PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:3100';
    const clinics = await prisma.clinic.findMany();
    const totals = { sent: 0, simulated: 0, skipped: 0, retry: 0, failed: 0 };

    for (const clinic of clinics) {
      const batch = await withTenant(prisma, clinic.id, (tx) =>
        tx.outboundMessage.findMany({
          where: { status: 'QUEUED', nextAttemptAt: { lte: new Date() } },
          orderBy: { createdAt: 'asc' },
          take: BATCH,
        }),
      );
      if (!batch.length) continue;
      const token =
        !demo && clinic.lineAccessTokenEnc ? decryptField(clinic.lineAccessTokenEnc) : null;
      const linkOpts = { liffId: clinic.liffId, appUrl, clinicSlug: clinic.slug };

      for (const m of batch) {
        const update = (data: Parameters<typeof prisma.outboundMessage.update>[0]['data']) =>
          withTenant(prisma, clinic.id, (tx) =>
            tx.outboundMessage.update({ where: { id: m.id }, data }),
          );
        // 示範站：記錄為模擬送出；正式環境未設定 access token：略過並註明原因
        if (demo) {
          await update({ status: 'SIMULATED', sentAt: new Date() });
          totals.simulated++;
          continue;
        }
        if (!token) {
          await update({ status: 'SKIPPED', lastError: '尚未設定 LINE Channel access token' });
          totals.skipped++;
          continue;
        }
        const text =
          decryptField(m.bodyEnc) +
          (m.linkPath !== null ? `\n\n${patientLink(linkOpts, m.linkPath)}` : '');
        let status: number | null = null;
        let error: string | null = null;
        try {
          const res = await fetch('https://api.line.me/v2/bot/message/push', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
              'x-line-retry-key': m.id,
            },
            body: JSON.stringify({ to: m.lineUserId, messages: [{ type: 'text', text }] }),
            signal: AbortSignal.timeout(10_000),
          });
          status = res.status;
          if (!res.ok) error = `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }

        // 409：同一個 retry key 已被接受（先前的請求其實成功了）
        if (status !== null && (status < 300 || status === 409)) {
          await update({
            status: 'SENT',
            sentAt: new Date(),
            attempts: { increment: 1 },
            lastError: null,
          });
          totals.sent++;
        } else if (status === null || status === 429 || status >= 500) {
          const attempts = m.attempts + 1;
          if (attempts >= MAX_ATTEMPTS) {
            await update({ status: 'FAILED', attempts, lastError: error });
            totals.failed++;
          } else {
            const wait = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)]!;
            await update({
              attempts,
              lastError: error,
              nextAttemptAt: new Date(Date.now() + wait * 60_000),
            });
            totals.retry++;
          }
        } else {
          await update({ status: 'FAILED', attempts: { increment: 1 }, lastError: error });
          totals.failed++;
        }
      }
    }
    if (Object.values(totals).some((n) => n > 0)) log('LINE 推播', totals);
  },
};
