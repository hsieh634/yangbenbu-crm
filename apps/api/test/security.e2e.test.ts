import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  cleanupDemoVisitorData,
  detectSecurityAlerts,
  hashPassword,
  withTenant,
} from '@yangbenbu/db';
import { SECURITY_ALERT_THRESHOLDS, type SecurityAlertItem } from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetEnvCache } from '../src/config/env';
import { MAX_FAILED_ATTEMPTS } from '../src/modules/auth/auth.service';
import {
  ACCOUNTS,
  DEMO_PASSWORD,
  as,
  clinicIdBySlug,
  db,
  login,
  startApp,
  type Caller,
} from './helpers';

// 這個檔案用較低的速率限制，才測得到上限
process.env.API_KEY_RATE_LIMIT_PER_MINUTE = '5';
process.env.LOGIN_RATE_LIMIT_MAX = '3';
resetEnvCache();

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let frontDesk: Caller;
let qingheAdmin: Caller;
let staffIds: Record<'doctor2' | 'health' | 'frontDesk', string>;

async function staffId(email: string) {
  return (await db.staff.findUniqueOrThrow({ where: { email } })).id;
}

async function call(
  method: 'GET' | 'POST',
  url: string,
  opts: { key?: string; ip?: string; body?: unknown } = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: opts.key ? { authorization: `Bearer ${opts.key}` } : {},
    remoteAddress: opts.ip,
    payload: opts.body as object | undefined,
  });
  return { status: res.statusCode, headers: res.headers, body: res.json() };
}

beforeAll(async () => {
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  admin = as(app, await login(app, ACCOUNTS.admin));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  qingheAdmin = as(app, await login(app, ACCOUNTS.adminQinghe));
  staffIds = {
    doctor2: await staffId(ACCOUNTS.doctor2),
    health: await staffId(ACCOUNTS.health),
    frontDesk: await staffId(ACCOUNTS.frontDesk),
  };
});

afterAll(async () => {
  process.env.API_KEY_RATE_LIMIT_PER_MINUTE = '';
  process.env.LOGIN_RATE_LIMIT_MAX = '100000';
  resetEnvCache();
  await app.close();
});

describe('異常存取告警：偵測規則', () => {
  // 固定在過去的時段，結果不受執行時間影響
  const NIGHT = new Date('2026-01-05T15:05:00Z'); // 台北 23:05
  const DAY = new Date('2026-01-06T03:02:00Z'); // 台北 11:02

  async function insertAccess(
    actorStaffId: string,
    at: Date,
    patientIds: string[],
    action = 'patient.read',
  ) {
    await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.createMany({
        data: patientIds.map((patientId, i) => ({
          clinicId: yangbenId,
          actorStaffId,
          action,
          outcome: 'SUCCESS' as const,
          resourceType: 'Patient',
          resourceId: patientId,
          patientId,
          ip: '10.0.0.8',
          createdAt: new Date(at.getTime() + i * 1000),
        })),
      }),
    );
  }

  const detect = (now: Date) =>
    withTenant(db, yangbenId, (tx) =>
      detectSecurityAlerts(tx, yangbenId, { now, timezone: 'Asia/Taipei' }),
    );

  const alertsAt = (windowStart: Date) =>
    withTenant(db, yangbenId, (tx) =>
      tx.securityAlert.findMany({ where: { windowStart }, orderBy: { kind: 'asc' } }),
    );

  it('深夜查看病患、短時間大量查看、帳號鎖定各自產生告警；API 金鑰的呼叫不列入', async () => {
    const patients = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findMany({
        select: { id: true },
        take: SECURITY_ALERT_THRESHOLDS.bulkPatients + 1,
      }),
    );
    expect(patients.length).toBe(SECURITY_ALERT_THRESHOLDS.bulkPatients + 1);
    const ids = patients.map((p) => p.id);

    // 深夜：6 位病患（門檻 5），未達大量查看門檻
    await insertAccess(staffIds.doctor2, NIGHT, ids.slice(0, 6));
    // 白天：31 位不同病患
    await insertAccess(staffIds.health, DAY, ids);
    // 介接系統以 API 金鑰在深夜大量讀取：不列入
    await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.createMany({
        data: ids.map((patientId) => ({
          clinicId: yangbenId,
          actorStaffId: staffIds.frontDesk,
          action: 'fhir.everything',
          outcome: 'SUCCESS' as const,
          patientId,
          metadata: { apiKey: { id: 'k', name: 'HIS' } },
          createdAt: NIGHT,
        })),
      }),
    );
    // 帳號鎖定
    await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.create({
        data: {
          clinicId: yangbenId,
          actorStaffId: staffIds.frontDesk,
          action: 'auth.account_locked',
          outcome: 'FAILURE',
          createdAt: new Date(NIGHT.getTime() + 60_000),
        },
      }),
    );

    expect(await detect(new Date('2026-01-05T15:10:00Z'))).toEqual({ created: 2, updated: 0 });
    const night = await alertsAt(new Date('2026-01-05T15:00:00Z'));
    expect(night.map((a) => [a.kind, a.actorStaffId, a.count])).toEqual([
      ['AFTER_HOURS_ACCESS', staffIds.doctor2, 6],
      ['ACCOUNT_LOCKED', staffIds.frontDesk, 1],
    ]);
    // 告警只記錄動作種類與 IP，不含病患 ID
    expect(night[0]!.details).toEqual({ actions: { 'patient.read': 6 }, ips: ['10.0.0.8'] });
    expect(JSON.stringify(night)).not.toContain(ids[0]);

    expect(await detect(new Date('2026-01-06T03:10:00Z'))).toEqual({ created: 1, updated: 0 });
    const day = await alertsAt(new Date('2026-01-06T03:00:00Z'));
    expect(day.map((a) => [a.kind, a.actorStaffId, a.count])).toEqual([
      ['BULK_PATIENT_ACCESS', staffIds.health, 31],
    ]);
  });

  it('重複掃描不會重複建立；次數增加時更新同一筆', async () => {
    expect(await detect(new Date('2026-01-05T15:10:00Z'))).toEqual({ created: 0, updated: 0 });
    const extra = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findMany({ select: { id: true }, skip: 6, take: 2 }),
    );
    await insertAccess(
      staffIds.doctor2,
      new Date('2026-01-05T15:12:00Z'),
      extra.map((p) => p.id),
    );
    expect(await detect(new Date('2026-01-05T15:14:00Z'))).toEqual({ created: 0, updated: 1 });
    const night = await alertsAt(new Date('2026-01-05T15:00:00Z'));
    expect(night.find((a) => a.kind === 'AFTER_HOURS_ACCESS')!.count).toBe(8);
  });
});

describe('異常存取告警：管理者檢視與確認', () => {
  let denied: SecurityAlertItem;

  it('多次權限不足的操作 → 立即掃描後出現告警', async () => {
    const found = async () => {
      expect((await admin('POST', '/security/alerts/scan')).status).toBe(201);
      const list = (await admin('GET', '/security/alerts?status=OPEN')).body as SecurityAlertItem[];
      return list.find((a) => a.kind === 'REPEATED_DENIED' && a.actor.id === staffIds.frontDesk);
    };
    // 跨越 15 分鐘的分段時可能分散在兩段，再做一輪即可
    for (let round = 0; round < 2 && !denied; round++) {
      for (let i = 0; i < SECURITY_ALERT_THRESHOLDS.denied; i++)
        expect((await frontDesk('GET', '/audit-logs')).status).toBe(403);
      denied = (await found())!;
    }
    expect(denied).toBeDefined();
    expect(denied.actor).toMatchObject({ name: expect.any(String), role: 'FRONT_DESK' });
    expect(denied.summary).toContain('權限不足被拒絕');
    expect(denied.details?.actions?.['access.denied']).toBeGreaterThanOrEqual(10);
    expect((await admin('GET', '/security/alerts/summary')).body.open).toBeGreaterThanOrEqual(1);
  });

  it('只有管理者能檢視；其他診所看不到', async () => {
    expect((await frontDesk('GET', '/security/alerts')).status).toBe(403);
    const other = (await qingheAdmin('GET', '/security/alerts')).body as SecurityAlertItem[];
    expect(other.some((a) => a.id === denied.id)).toBe(false);
    expect(
      (await qingheAdmin('POST', `/security/alerts/${denied.id}/acknowledge`, {})).status,
    ).toBe(404);
  });

  it('確認後結案並留下稽核紀錄', async () => {
    const res = await admin('POST', `/security/alerts/${denied.id}/acknowledge`, {
      note: '已與櫃檯確認是誤點報表',
    });
    expect(res.status).toBe(201);
    const list = (await admin('GET', '/security/alerts?status=ACKNOWLEDGED'))
      .body as SecurityAlertItem[];
    expect(list.find((a) => a.id === denied.id)).toMatchObject({
      status: 'ACKNOWLEDGED',
      note: '已與櫃檯確認是誤點報表',
      acknowledgedBy: expect.any(String),
    });
    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'security_alert.acknowledge', resourceId: denied.id },
      }),
    );
    expect(audit).not.toBeNull();
  });

  it('帳號被鎖定時，在任職的診所留下紀錄', async () => {
    const email = `lock-test-${Date.now()}@yangbenbu.demo`;
    const staff = await db.staff.create({
      data: { email, name: '鎖定測試', passwordHash: await hashPassword(DEMO_PASSWORD) },
    });
    await withTenant(db, yangbenId, (tx) =>
      tx.clinicMembership.create({
        data: { clinicId: yangbenId, staffId: staff.id, role: 'FRONT_DESK' },
      }),
    );
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
      const res = await call('POST', '/auth/login', {
        ip: `192.0.2.${100 + i}`, // 每次換 IP，避開登入速率限制
        body: { email, password: 'wrong-password' },
      });
      expect(res.status).toBe(401);
    }
    const rows = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findMany({ where: { action: 'auth.account_locked', actorStaffId: staff.id } }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.clinicId).toBe(yangbenId);
  });
});

it('示範站：試用者確認過的示範告警，24 小時後重新打開', async () => {
  const windowStart = new Date('2026-02-01T15:00:00Z');
  const make = (ip: string) =>
    withTenant(db, yangbenId, (tx) =>
      tx.securityAlert.create({
        data: {
          clinicId: yangbenId,
          kind: 'AFTER_HOURS_ACCESS',
          actorStaffId: staffIds.doctor2,
          windowStart: new Date(windowStart.getTime() + (ip === '114.32.18.77' ? 0 : 900_000)),
          windowEnd: new Date(windowStart.getTime() + 1_800_000),
          count: 7,
          details: { actions: {}, ips: [ip] },
          status: 'ACKNOWLEDGED',
          acknowledgedAt: new Date(Date.now() - 48 * 3_600_000),
        },
      }),
    );
  const demo = await make('114.32.18.77');
  const visitor = await make('10.1.1.1');
  await cleanupDemoVisitorData(db, yangbenId, new Date());
  const after = await withTenant(db, yangbenId, (tx) =>
    tx.securityAlert.findMany({ where: { id: { in: [demo.id, visitor.id] } } }),
  );
  expect(after.find((a) => a.id === demo.id)!.status).toBe('OPEN');
  expect(after.find((a) => a.id === visitor.id)!.status).toBe('ACKNOWLEDGED');
});

describe('API 金鑰：來源 IP 限制與速率限制', () => {
  let key: string;
  let keyId: string;

  it('建立時可限制來源 IP；格式錯誤會被拒絕', async () => {
    expect(
      (await admin('POST', '/integration/api-keys', { name: 'X', allowedIps: ['300.1.1.1'] }))
        .status,
    ).toBe(400);
    const res = await admin('POST', '/integration/api-keys', {
      name: '限制 IP',
      allowedIps: ['203.0.113.0/24', ' 2001:db8::/32 ', '203.0.113.0/24'],
    });
    expect(res.status).toBe(201);
    expect(res.body.allowedIps).toEqual(['203.0.113.0/24', '2001:db8::/32']);
    key = res.body.key;
    keyId = res.body.id;
  });

  it('允許的網段可以呼叫；其他 IP 被拒絕並寫入稽核', async () => {
    expect((await call('GET', '/fhir/Patient?_count=1', { key, ip: '203.0.113.77' })).status).toBe(
      200,
    );
    expect(
      (await call('GET', '/fhir/Patient?_count=1', { key, ip: '::ffff:203.0.113.8' })).status,
    ).toBe(200);
    expect((await call('GET', '/fhir/Patient?_count=1', { key, ip: '2001:db8:1::5' })).status).toBe(
      200,
    );
    const blocked = await call('GET', '/fhir/Patient?_count=1', { key, ip: '198.51.100.1' });
    expect(blocked.status).toBe(403);
    expect(blocked.body.issue[0].details.coding[0].code).toBe('API_KEY_IP_NOT_ALLOWED');
    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'access.denied', ip: '198.51.100.1' },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(audit?.metadata).toMatchObject({ reason: 'ip_not_allowed', apiKey: { id: keyId } });
  });

  it('管理者可以修改允許的 IP；清空代表不限制', async () => {
    expect(
      (await frontDesk('PATCH', `/integration/api-keys/${keyId}`, { allowedIps: [] })).status,
    ).toBe(403);
    const res = await admin('PATCH', `/integration/api-keys/${keyId}`, { allowedIps: [] });
    expect(res.body.allowedIps).toEqual([]);
    expect((await call('GET', '/fhir/Patient?_count=1', { key, ip: '198.51.100.1' })).status).toBe(
      200,
    );
    const list = (await admin('GET', '/integration/api-keys')).body;
    expect(list.find((k: { id: string }) => k.id === keyId).allowedIps).toEqual([]);
  });

  it('每分鐘呼叫次數有上限（429 + Retry-After）', async () => {
    // 前面已呼叫 4 次（被拒絕的不算），上限 5 次
    const ok = await call('GET', '/fhir/Patient?_count=1', { key, ip: '203.0.113.9' });
    expect(ok.status).toBe(200);
    expect(ok.headers['ratelimit-remaining']).toBe('0');
    const limited = await call('GET', '/fhir/Patient?_count=1', { key, ip: '203.0.113.9' });
    expect(limited.status).toBe(429);
    expect(limited.body.issue[0]).toMatchObject({
      code: 'throttled',
      details: { coding: [{ code: 'RATE_LIMITED' }] },
    });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    await admin('DELETE', `/integration/api-keys/${keyId}`);
  });
});

describe('登入速率限制', () => {
  it('同一個 IP 登入失敗太多次 → 暫時擋下，即使密碼正確；其他 IP 不受影響', async () => {
    const ip = '192.0.2.50';
    for (let i = 0; i < 3; i++) {
      const res = await call('POST', '/auth/login', {
        ip,
        body: { email: `nobody-${i}@example.com`, password: 'x' },
      });
      expect(res.status).toBe(401);
    }
    const blocked = await call('POST', '/auth/login', {
      ip,
      body: { email: ACCOUNTS.admin, password: DEMO_PASSWORD },
    });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    expect(blocked.headers['retry-after']).toBeDefined();

    const other = await call('POST', '/auth/login', {
      ip: '192.0.2.51',
      body: { email: ACCOUNTS.admin, password: DEMO_PASSWORD },
    });
    expect(other.status).toBe(200);
  });

  it('登入成功不計入次數', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await call('POST', '/auth/login', {
        ip: '192.0.2.60',
        body: { email: ACCOUNTS.admin, password: DEMO_PASSWORD },
      });
      expect(res.status).toBe(200);
    }
  });
});
