import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  cleanupDemoVisitorData,
  detectSecurityAlerts,
  dispatchAlertNotifications,
  encryptField,
  isPrivateAddress,
  withTenant,
} from '@yangbenbu/db';
import type {
  AlertNotificationItem,
  AlertNotifySettings,
  SecurityAlertItem,
} from '@yangbenbu/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let qingheId: string;
let admin: Caller;
let frontDesk: Caller;
let qingheAdmin: Caller;
let original: { alertEmails: string[]; alertWebhookUrlEnc: string | null };

// 本機 Webhook 接收端：記錄收到的內容，回應碼可調整
let server: Server;
let hookUrl: string;
let received: { path: string; body: Record<string, unknown> }[] = [];
let replyStatus = 200;

const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/SECRETTOKEN123';

async function setClinic(data: { alertEmails?: string[]; alertWebhookUrlEnc?: string | null }) {
  await db.clinic.update({ where: { id: yangbenId }, data });
}

async function clearNotifications(clinicId = yangbenId) {
  await withTenant(db, clinicId, (tx) => tx.alertNotification.deleteMany({}));
}

async function notifications() {
  return withTenant(db, yangbenId, (tx) =>
    tx.alertNotification.findMany({ orderBy: [{ createdAt: 'asc' }, { channel: 'asc' }] }),
  );
}

beforeAll(async () => {
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  qingheId = await clinicIdBySlug('demo-qinghe');
  admin = as(app, await login(app, ACCOUNTS.admin));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  qingheAdmin = as(app, await login(app, ACCOUNTS.adminQinghe));
  original = await db.clinic.findUniqueOrThrow({
    where: { id: yangbenId },
    select: { alertEmails: true, alertWebhookUrlEnc: true },
  });
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      received.push({ path: req.url ?? '', body: JSON.parse(raw || '{}') });
      res.statusCode = replyStatus;
      res.end(replyStatus < 300 ? 'ok' : 'error');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  hookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook/secret-path`;
});

afterAll(async () => {
  await setClinic(original);
  await clearNotifications();
  await clearNotifications(qingheId);
  server.close();
  await app.close();
});

beforeEach(async () => {
  received = [];
  replyStatus = 200;
  await clearNotifications();
});

describe('告警通知設定', () => {
  it('管理者可以讀取與修改；Webhook 網址只寫不讀，加密儲存', async () => {
    const res = await admin('PUT', '/security/notify/settings', {
      emails: ['Owner@Clinic.example', 'owner@clinic.example', '', 'it@clinic.example'],
      webhookUrl: SLACK_URL,
    });
    expect(res.status).toBe(200);
    const s = res.body as AlertNotifySettings;
    expect(s.emails).toEqual(['owner@clinic.example', 'it@clinic.example']);
    expect(s.webhook).toEqual({ host: 'hooks.slack.com', kind: 'SLACK' });
    expect(JSON.stringify(s)).not.toContain('SECRETTOKEN');

    const row = await db.clinic.findUniqueOrThrow({ where: { id: yangbenId } });
    expect(row.alertWebhookUrlEnc).toBeTruthy();
    expect(row.alertWebhookUrlEnc).not.toContain('SECRETTOKEN');

    // 不傳 webhookUrl：維持原設定
    const keep = await admin('PUT', '/security/notify/settings', {
      emails: ['owner@clinic.example'],
    });
    expect((keep.body as AlertNotifySettings).webhook?.host).toBe('hooks.slack.com');

    // 稽核只記錄主機，不記錄網址中的金鑰
    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'settings.alert_notify.update' },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(JSON.stringify(audit?.metadata)).toContain('hooks.slack.com');
    expect(JSON.stringify(audit?.metadata)).not.toContain('SECRETTOKEN');

    // 空字串：移除 Webhook
    const removed = await admin('PUT', '/security/notify/settings', {
      emails: ['owner@clinic.example'],
      webhookUrl: '',
    });
    expect((removed.body as AlertNotifySettings).webhook).toBeNull();
  });

  it('格式檢查：只接受 https 網址、最多 5 個 Email', async () => {
    const http = await admin('PUT', '/security/notify/settings', {
      emails: [],
      webhookUrl: 'http://hooks.slack.com/services/x',
    });
    expect(http.status).toBe(400);
    const bad = await admin('PUT', '/security/notify/settings', { emails: ['not-an-email'] });
    expect(bad.status).toBe(400);
    const many = await admin('PUT', '/security/notify/settings', {
      emails: Array.from({ length: 6 }, (_, i) => `a${i}@clinic.example`),
    });
    expect(many.status).toBe(400);
  });

  it('櫃檯不能讀取或修改；各診所設定互不影響', async () => {
    expect((await frontDesk('GET', '/security/notify/settings')).status).toBe(403);
    expect(
      (await frontDesk('PUT', '/security/notify/settings', { emails: ['x@clinic.example'] }))
        .status,
    ).toBe(403);
    await admin('PUT', '/security/notify/settings', { emails: ['owner@clinic.example'] });
    const other = await qingheAdmin('GET', '/security/notify/settings');
    expect((other.body as AlertNotifySettings).emails).not.toContain('owner@clinic.example');
  });
});

describe('測試通知與發送', () => {
  it('測試通知依設定建立 Email 與 Webhook 各一筆，30 秒內不能重送', async () => {
    await setClinic({
      alertEmails: ['owner@clinic.example'],
      alertWebhookUrlEnc: encryptField(SLACK_URL),
    });
    const res = await admin('POST', '/security/notify/test');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ queued: 2 });
    const rows = await notifications();
    expect(rows.map((r) => [r.channel, r.target])).toEqual([
      ['EMAIL', 'owner@clinic.example'],
      ['WEBHOOK', 'hooks.slack.com'],
    ]);
    expect(rows[0]!.subject).toContain('【測試】');

    const again = await admin('POST', '/security/notify/test');
    expect(again.status).toBe(429);

    const history = await admin('GET', '/security/notify/history');
    expect((history.body as AlertNotificationItem[]).length).toBe(2);
    // 其他診所看不到
    const other = await qingheAdmin('GET', '/security/notify/history');
    expect((other.body as AlertNotificationItem[]).length).toBe(0);
  });

  it('沒有設定任何通知對象時，測試通知回報錯誤', async () => {
    await setClinic({ alertEmails: [], alertWebhookUrlEnc: null });
    const res = await qingheAdmin('POST', '/security/notify/test');
    expect(res.status).toBe(400);
  });

  it('Webhook：送到自訂網址（通用 JSON 格式），寄信以 SMTP 函式送出', async () => {
    await setClinic({
      alertEmails: ['owner@clinic.example', 'it@clinic.example'],
      alertWebhookUrlEnc: encryptField(hookUrl),
    });
    await withTenant(db, yangbenId, async (tx) => {
      const clinic = await tx.clinic.findUniqueOrThrow({ where: { id: yangbenId } });
      const { enqueueAlertNotifications } = await import('@yangbenbu/db');
      await enqueueAlertNotifications(tx, clinic, { subject: 'S', body: 'B' }, null);
    });
    const mails: { to: string[]; subject: string }[] = [];
    const totals = await dispatchAlertNotifications(db, {
      demo: false,
      clinicId: yangbenId,
      allowPrivateNetwork: true,
      sendMail: async (m) => void mails.push(m),
    });
    expect(totals.sent).toBe(2);
    expect(mails).toEqual([
      { to: ['owner@clinic.example', 'it@clinic.example'], subject: 'S', text: 'B' },
    ]);
    expect(received).toHaveLength(1);
    expect(received[0]!.path).toBe('/hook/secret-path');
    expect(received[0]!.body).toMatchObject({ event: 'test', subject: 'S', text: 'S\nB' });
    const rows = await notifications();
    expect(rows.every((r) => r.status === 'SENT' && r.sentAt)).toBe(true);
    // 紀錄只有主機，沒有網址路徑
    expect(rows.find((r) => r.channel === 'WEBHOOK')!.target).toBe('127.0.0.1');
  });

  it('預設不允許送到內部網路；沒有 SMTP 時 Email 標記為略過', async () => {
    await setClinic({
      alertEmails: ['owner@clinic.example'],
      alertWebhookUrlEnc: encryptField(hookUrl),
    });
    await withTenant(db, yangbenId, async (tx) => {
      const clinic = await tx.clinic.findUniqueOrThrow({ where: { id: yangbenId } });
      const { enqueueAlertNotifications } = await import('@yangbenbu/db');
      await tx.alertNotification.deleteMany({});
      await enqueueAlertNotifications(tx, clinic, { subject: 'S', body: 'B' }, null);
    });
    const totals = await dispatchAlertNotifications(db, { demo: false, clinicId: yangbenId });
    expect(totals).toMatchObject({ failed: 1, skipped: 1 });
    expect(received).toHaveLength(0);
    const rows = await notifications();
    expect(rows.find((r) => r.channel === 'WEBHOOK')).toMatchObject({
      status: 'FAILED',
      lastError: '不允許傳送到內部網路位址',
    });
    expect(rows.find((r) => r.channel === 'EMAIL')).toMatchObject({ status: 'SKIPPED' });
  });

  it('對方 5xx：退避重試；4xx：直接失敗；示範模式只記錄', async () => {
    await setClinic({ alertEmails: [], alertWebhookUrlEnc: encryptField(hookUrl) });
    const enqueue = () =>
      withTenant(db, yangbenId, async (tx) => {
        const clinic = await tx.clinic.findUniqueOrThrow({ where: { id: yangbenId } });
        const { enqueueAlertNotifications } = await import('@yangbenbu/db');
        await enqueueAlertNotifications(tx, clinic, { subject: 'S', body: 'B' }, null);
      });
    const opts = { demo: false, clinicId: yangbenId, allowPrivateNetwork: true };

    await enqueue();
    replyStatus = 503;
    const now = new Date();
    expect((await dispatchAlertNotifications(db, { ...opts, now })).retry).toBe(1);
    let [row] = await notifications();
    expect(row).toMatchObject({ status: 'QUEUED', attempts: 1 });
    expect(row!.nextAttemptAt.getTime()).toBe(now.getTime() + 60_000);
    // 還沒到重試時間：不會再送
    expect((await dispatchAlertNotifications(db, { ...opts, now })).retry).toBe(0);

    replyStatus = 404;
    const later = new Date(now.getTime() + 61_000);
    expect((await dispatchAlertNotifications(db, { ...opts, now: later })).failed).toBe(1);
    [row] = await notifications();
    expect(row).toMatchObject({ status: 'FAILED', attempts: 2 });
    expect(row!.lastError).toContain('HTTP 404');

    await clearNotifications();
    await enqueue();
    const received0 = received.length;
    expect((await dispatchAlertNotifications(db, { ...opts, demo: true })).simulated).toBe(1);
    expect(received.length).toBe(received0);
  });
});

describe('新告警自動通知', () => {
  const NIGHT = new Date('2026-02-02T15:04:00Z'); // 台北 23:04

  it('偵測到新告警時建立通知；同一筆告警次數增加不重複通知；內容不含病患資料', async () => {
    await setClinic({ alertEmails: ['owner@clinic.example'], alertWebhookUrlEnc: null });
    const actor = await db.staff.findUniqueOrThrow({ where: { email: ACCOUNTS.doctor2 } });
    const patients = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findMany({ select: { id: true, name: true, chartNo: true }, take: 7 }),
    );
    const insert = (list: typeof patients, offset: number) =>
      withTenant(db, yangbenId, (tx) =>
        tx.auditLog.createMany({
          data: list.map((p, i) => ({
            clinicId: yangbenId,
            actorStaffId: actor.id,
            actorRole: 'DOCTOR' as const,
            action: 'patient.read',
            outcome: 'SUCCESS' as const,
            resourceType: 'Patient',
            resourceId: p.id,
            patientId: p.id,
            ip: '203.0.113.9',
            createdAt: new Date(NIGHT.getTime() + (offset + i) * 1000),
          })),
        }),
      );
    await insert(patients.slice(0, 5), 0);
    const detect = () =>
      withTenant(db, yangbenId, (tx) =>
        detectSecurityAlerts(tx, yangbenId, {
          now: new Date(NIGHT.getTime() + 5 * 60_000),
          appUrl: 'https://crm.example',
        }),
      );
    expect((await detect()).created).toBe(1);
    let rows = await notifications();
    expect(rows).toHaveLength(1);
    const n = rows[0]!;
    expect(n.subject).toBe('【安全告警】養本堂中醫診所（示範）：深夜查看病患資料');
    expect(n.body).toContain('許心怡');
    expect(n.body).toContain('5 位病患');
    expect(n.body).toContain('203.0.113.9');
    expect(n.body).toContain('https://crm.example/security-alerts');
    expect(n.body).toMatch(/時段：02\/02 23:00–23:15/);
    for (const p of patients) {
      expect(n.body).not.toContain(p.name);
      expect(n.body).not.toContain(p.chartNo);
    }

    await insert(patients.slice(5), 10);
    expect((await detect()).updated).toBe(1);
    rows = await notifications();
    expect(rows).toHaveLength(1);

    // 告警清單附上通知狀態
    const list = await admin('GET', '/security/alerts');
    const alert = (list.body as SecurityAlertItem[]).find((a) => a.id === n.alertId)!;
    expect(alert.notifications).toEqual([{ channel: 'EMAIL', status: 'QUEUED' }]);

    await withTenant(db, yangbenId, async (tx) => {
      await tx.securityAlert.deleteMany({ where: { id: n.alertId! } });
    });
  });
});

describe('示範站與防護', () => {
  it('內部網路位址判斷', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '::1',
      'fd00::1',
      '::ffff:10.0.0.1',
      '0.0.0.0',
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '203.0.114.1', '2001:4860:4860::8888'])
      expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('示範站：試用者改過的通知設定在 24 小時後還原', async () => {
    await admin('PUT', '/security/notify/settings', {
      emails: ['visitor@example.com'],
      webhookUrl: SLACK_URL,
    });
    await cleanupDemoVisitorData(db, yangbenId, new Date());
    let row = await db.clinic.findUniqueOrThrow({ where: { id: yangbenId } });
    expect(row.alertEmails).toEqual(['visitor@example.com']);

    await cleanupDemoVisitorData(db, yangbenId, new Date(Date.now() + 25 * 3_600_000));
    row = await db.clinic.findUniqueOrThrow({ where: { id: yangbenId } });
    expect(row.alertEmails).toEqual(['admin@yangbenbu.demo']);
    expect(row.alertWebhookUrlEnc).toBeNull();
  });
});
