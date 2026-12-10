import { createHmac } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { queueDailyReminders, withTenant } from '@yangbenbu/db';
import {
  addDays,
  CONSTITUTION_QUESTIONNAIRE,
  zonedDateTime,
  type Answers,
} from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetEnvCache } from '../src/config/env';
import {
  ACCOUNTS,
  as,
  clinicIdBySlug,
  db,
  login,
  nextWeekday,
  startApp,
  type Caller,
} from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let frontDesk: Caller;
let health: Caller;
let config: { doctors: { id: string }[]; clinic: { today: string } };
const CHANNEL_ID = '1234567890';
const SECRET = '0123456789abcdef0123456789abcdef';

/** 以病患身分呼叫：取得 Set-Cookie 中的 yb_patient */
function patientCookie(setCookie: string | string[] | undefined) {
  const list = Array.isArray(setCookie) ? setCookie : [setCookie ?? ''];
  return list.find((c) => c.startsWith('yb_patient='))!.split(';')[0]!;
}
async function demoLogin(persona: 'bound' | 'new') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/me/auth/demo',
    payload: { clinicSlug: 'demo-yangben', persona },
  });
  expect(res.statusCode).toBe(200);
  return as(app, patientCookie(res.headers['set-cookie']));
}
async function lineLogin(sub: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/me/auth/line',
    payload: { clinicSlug: 'demo-yangben', idToken: `fake-id-token-for-${sub}` },
  });
  expect(res.statusCode).toBe(200);
  return as(app, patientCookie(res.headers['set-cookie']));
}

beforeAll(async () => {
  // LINE 的 ID token 驗證端點：測試中以假的回應取代（不呼叫 LINE）
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === 'https://api.line.me/oauth2/v2.1/verify') {
      const token = new URLSearchParams(String(init?.body)).get('id_token') ?? '';
      if (!token.startsWith('fake-id-token-for-')) return new Response('{}', { status: 400 });
      return Response.json({
        sub: token.replace('fake-id-token-for-', ''),
        name: '測試',
        aud: CHANNEL_ID,
      });
    }
    return realFetch(input, init);
  });
  process.env.DEMO_MODE = 'true';
  resetEnvCache();
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  admin = as(app, await login(app, ACCOUNTS.admin));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  health = as(app, await login(app, ACCOUNTS.health));
  config = (await frontDesk('GET', '/clinic/config')).body;
});
afterAll(async () => {
  await db.clinic.update({
    where: { slug: 'demo-yangben' },
    data: {
      lineLoginChannelId: null,
      liffId: null,
      lineChannelSecretEnc: null,
      lineAccessTokenEnc: null,
    },
  });
  process.env.DEMO_MODE = 'false';
  resetEnvCache();
  vi.restoreAllMocks();
  await app.close();
  await db.$disconnect();
});

describe('病患端登入', () => {
  it('示範站且未設定 LINE：可以模擬登入；已綁定的示範帳號直接看到自己的資料', async () => {
    const info = await app.inject({ method: 'GET', url: '/api/v1/me/clinic/demo-yangben' });
    expect(info.json()).toMatchObject({ demoLogin: true, liffId: null });
    const me = await demoLogin('bound');
    const profile = await me('GET', '/me');
    expect(profile.body).toMatchObject({ bound: true, clinic: { slug: 'demo-yangben' } });
    expect((await me('GET', '/me/home')).status).toBe(200);
  });

  it('尚未綁定只能呼叫綁定 API', async () => {
    const me = await demoLogin('new');
    expect((await me('GET', '/me')).body.bound).toBe(false);
    expect((await me('GET', '/me/home')).body.code).toBe('NOT_BOUND');
  });

  it('員工與病患的 Session 互不通用', async () => {
    const me = await demoLogin('bound');
    expect((await frontDesk('GET', '/me/home')).status).toBe(401);
    expect((await me('GET', '/patients')).status).toBe(401);
  });

  it('公開示範站不開放修改 LINE 設定', async () => {
    const res = await admin('PUT', '/clinic/line', { liffId: '1234567890-AbCdEfGh' });
    expect(res.body.code).toBe('DEMO_READONLY');
  });

  it('設定 LINE 後，模擬登入關閉，改用 LINE ID token 登入', async () => {
    process.env.DEMO_MODE = 'false';
    resetEnvCache();
    const res = await admin('PUT', '/clinic/line', {
      lineLoginChannelId: CHANNEL_ID,
      channelSecret: SECRET,
    });
    process.env.DEMO_MODE = 'true';
    resetEnvCache();
    expect(res.body).toMatchObject({ lineLoginChannelId: CHANNEL_ID, hasChannelSecret: true });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    const demo = await app.inject({
      method: 'POST',
      url: '/api/v1/me/auth/demo',
      payload: { clinicSlug: 'demo-yangben', persona: 'bound' },
    });
    expect(demo.json().code).toBe('DEMO_LOGIN_DISABLED');
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/me/auth/line',
      payload: { clinicSlug: 'demo-yangben', idToken: 'forged-token-xxxxxxxxxxxxxxxx' },
    });
    expect(bad.json().code).toBe('LINE_TOKEN_INVALID');
    expect((await health('GET', '/clinic/line')).status).toBe(403);
  });
});

describe('綁定', () => {
  let target: { id: string; phone: string; birthDate: string };

  beforeAll(async () => {
    const p = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findFirstOrThrow({
        where: { deletedAt: null, lineBindings: { none: { unboundAt: null } } },
        orderBy: { chartNo: 'desc' },
      }),
    );
    target = { id: p.id, phone: p.phone, birthDate: p.birthDate.toISOString().slice(0, 10) };
  });

  it('手機與生日不符：不透露哪一項錯；同一個 LINE 帳號失敗 5 次鎖定，重新登入也一樣', async () => {
    const me = await lineLogin('Uattacker');
    for (let i = 0; i < 5; i++) {
      const r = await me('POST', '/me/bind', {
        phone: '0900000000',
        birthDate: target.birthDate,
        consent: true,
      });
      expect(r.body.code).toBe('BIND_MISMATCH');
    }
    const again = await lineLogin('Uattacker');
    const locked = await again('POST', '/me/bind', {
      phone: target.phone,
      birthDate: target.birthDate,
      consent: true,
    });
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('BIND_LOCKED');
  });

  it('未勾選同意不能綁定；正確資料綁定成功；同一位病患不能再被其他 LINE 帳號綁定', async () => {
    const me = await lineLogin('Upatient-a');
    expect(
      (await me('POST', '/me/bind', { phone: target.phone, birthDate: target.birthDate })).status,
    ).toBe(400);
    const ok = await me('POST', '/me/bind', {
      phone: target.phone,
      birthDate: target.birthDate,
      consent: true,
    });
    expect(ok.body).toEqual({ bound: true });
    expect((await me('GET', '/me')).body.bound).toBe(true);

    const other = await lineLogin('Upatient-b');
    const dup = await other('POST', '/me/bind', {
      phone: target.phone,
      birthDate: target.birthDate,
      consent: true,
    });
    expect(dup.body.code).toBe('PATIENT_ALREADY_BOUND');
  });

  it('櫃檯解除綁定後，該 LINE 帳號立即無法再看到資料', async () => {
    const me = await lineLogin('Upatient-a');
    expect((await me('GET', '/me/home')).status).toBe(200);
    expect((await frontDesk('GET', `/patients/${target.id}/line`)).body.bound).toBe(true);
    expect((await frontDesk('POST', `/patients/${target.id}/line/unbind`)).status).toBe(204);
    expect((await me('GET', '/me/home')).status).toBe(401);
  });
});

describe('病患在 LINE 預約', () => {
  let me: Caller;
  let myId: string;
  let monday: string;
  beforeAll(async () => {
    me = await lineLogin('Ubooker');
    const p = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findFirstOrThrow({
        where: { deletedAt: null, lineBindings: { none: { unboundAt: null } } },
        orderBy: { chartNo: 'asc' },
        skip: 2,
      }),
    );
    myId = p.id;
    await me('POST', '/me/bind', {
      phone: p.phone,
      birthDate: p.birthDate.toISOString().slice(0, 10),
      consent: true,
    });
    monday = nextWeekday(config.clinic.today, 1, 14);
  });

  it('只看得到可預約／額滿，看不到別人預約了幾位', async () => {
    const res = await me('GET', `/me/availability?date=${monday}`);
    const slot = res.body.doctors[0].slots[0];
    expect([0, slot.capacity]).toContain(slot.booked);
  });

  it('預約成功（來源為 LINE），稽核紀錄的操作人是病患本人；最多保留 3 筆', async () => {
    const at = (m: number) => zonedDateTime(monday, m).toISOString();
    const first = await me('POST', '/me/appointments', {
      doctorId: config.doctors[0]!.id,
      startAt: at(9 * 60),
    });
    expect(first.status).toBe(201);
    const log = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({ where: { action: 'appointment.create', resourceId: first.body.id } }),
    );
    expect(log).toMatchObject({ actorStaffId: null, outcome: 'SUCCESS' });
    expect(log?.actorPatientId).toBeTruthy();
    const staffView = await frontDesk('GET', `/appointments?from=${monday}&to=${monday}`);
    expect(staffView.body.find((a: { id: string }) => a.id === first.body.id).source).toBe('LINE');

    await me('POST', '/me/appointments', {
      doctorId: config.doctors[0]!.id,
      startAt: at(9 * 60 + 30),
    });
    await me('POST', '/me/appointments', { doctorId: config.doctors[0]!.id, startAt: at(10 * 60) });
    const fourth = await me('POST', '/me/appointments', {
      doctorId: config.doctors[0]!.id,
      startAt: at(10 * 60 + 30),
    });
    expect(fourth.body.code).toBe('TOO_MANY_UPCOMING');
  });

  it('可以取消自己的預約；別人的預約回應與不存在相同', async () => {
    const { upcoming } = (await me('GET', '/me/appointments')).body;
    expect(upcoming[0].cancellable).toBe(true);
    expect((await me('POST', `/me/appointments/${upcoming[0].id}/cancel`)).status).toBe(204);
    const other = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findFirstOrThrow({
        where: { id: { not: myId }, deletedAt: null },
        select: { id: true },
      }),
    );
    const foreign = (
      await frontDesk('POST', '/appointments', {
        patientId: other.id,
        doctorId: config.doctors[0]!.id,
        startAt: zonedDateTime(monday, 11 * 60).toISOString(),
      })
    ).body;
    expect(foreign.id).toBeTruthy();
    expect((await me('POST', `/me/appointments/${foreign.id}/cancel`)).status).toBe(404);
    expect((await me('POST', `/me/appointments/${foreign.id}/cancel`)).status).toBe(404);
  });
});

describe('LINE 問卷與推播佇列', () => {
  let me: Caller;
  let patientId: string;
  let inviteId: string;
  beforeAll(async () => {
    me = await lineLogin('Uquestion');
    const p = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findFirstOrThrow({
        where: { deletedAt: null, lineBindings: { none: { unboundAt: null } } },
        orderBy: { chartNo: 'asc' },
        skip: 5,
      }),
    );
    patientId = p.id;
    await me('POST', '/me/bind', {
      phone: p.phone,
      birthDate: p.birthDate.toISOString().slice(0, 10),
      consent: true,
    });
  });

  it('櫃檯發送問卷：已綁定 LINE 的病患會收到訊息（排入佇列，內容加密）', async () => {
    const tpl = (await frontDesk('GET', '/questionnaire-templates')).body.find(
      (t: { code: string }) => t.code === 'TCM_CONSTITUTION',
    );
    const res = await frontDesk('POST', `/patients/${patientId}/questionnaire-invites`, {
      templateId: tpl.id,
    });
    expect(res.body.delivery).toBe('queued');
    inviteId = res.body.inviteId;
    const [row] = await withTenant(
      db,
      yangbenId,
      (tx) =>
        tx.$queryRaw<{ body_enc: string; status: string }[]>`
        SELECT body_enc, status FROM outbound_message WHERE patient_id = ${patientId}::uuid`,
    );
    expect(row).toMatchObject({ status: 'QUEUED' });
    expect(row!.body_enc).toMatch(/^v2:/);
    const log = await admin('GET', `/line/messages?patientId=${patientId}`);
    expect(log.body[0]).toMatchObject({ kind: 'QUESTIONNAIRE_INVITE', status: 'QUEUED' });
    expect(log.body[0].link).toContain(`/questionnaires/${inviteId}`);
  });

  it('病患可以暫存，下次接著填；送出後邀請關閉，結果病患與健管師都看得到', async () => {
    expect((await me('GET', '/me/questionnaires')).body.map((i: { id: string }) => i.id)).toContain(
      inviteId,
    );
    expect(
      (await me('PUT', `/me/questionnaires/${inviteId}/draft`, { answers: { p1: 4 } })).status,
    ).toBe(204);
    expect((await me('GET', `/me/questionnaires/${inviteId}`)).body.draft).toEqual({ p1: 4 });
    expect(
      (await me('POST', `/me/questionnaires/${inviteId}/submit`, { answers: { p1: 4 } })).body.code,
    ).toBe('INVALID_ANSWERS');
    const answers: Answers = {};
    for (const q of CONSTITUTION_QUESTIONNAIRE.questions)
      answers[q.id] = q.dimension === 'yang_deficiency' ? 5 : 1;
    const done = await me('POST', `/me/questionnaires/${inviteId}/submit`, { answers });
    expect(done.body.summary).toBe('陽虛質');
    expect((await me('POST', `/me/questionnaires/${inviteId}/submit`, { answers })).body.code).toBe(
      'INVITE_CLOSED',
    );
    expect((await me('GET', '/me/results')).body[0].result.summary).toBe('陽虛質');
    const staff = await health('GET', `/patients/${patientId}/questionnaire-responses`);
    expect(staff.body[0]).toMatchObject({ source: 'LINE', filledBy: null });
  });

  it('病患只能記錄自己量得到的數據', async () => {
    expect((await me('POST', '/me/observations', { type: 'WEIGHT', value: 61.5 })).status).toBe(
      201,
    );
    expect((await me('POST', '/me/observations', { type: 'BODY_FAT', value: 25 })).body.code).toBe(
      'TYPE_NOT_ALLOWED',
    );
    const staff = await health('GET', `/patients/${patientId}/observations`);
    expect(staff.body.find((o: { type: string }) => o.type === 'WEIGHT').source).toBe('PATIENT');
  });

  it('每日提醒：明天的預約排入佇列，內容個人化；重複執行不會重複建立', async () => {
    const tomorrow = addDays(config.clinic.today, 1);
    await withTenant(db, yangbenId, (tx) =>
      tx.appointment.create({
        data: {
          patientId,
          doctorId: config.doctors[0]!.id,
          startAt: zonedDateTime(tomorrow, 9 * 60 + 30),
          endAt: zonedDateTime(tomorrow, 9 * 60 + 45),
        },
      }),
    );
    const opts = { today: config.clinic.today, tz: 'Asia/Taipei', clinicName: '養本堂' };
    const first = await withTenant(db, yangbenId, (tx) => queueDailyReminders(tx, opts));
    const second = await withTenant(db, yangbenId, (tx) => queueDailyReminders(tx, opts));
    expect(first.appointments).toBeGreaterThanOrEqual(1);
    expect(second.appointments).toBe(0);
    const msgs = (await admin('GET', `/line/messages?patientId=${patientId}`)).body;
    const reminder = msgs.find((m: { kind: string }) => m.kind === 'APPOINTMENT_REMINDER');
    expect(reminder.body).toMatch(/明天 .* 09:30 有陳柏翰醫師/);
    expect(reminder.body).not.toContain(msgs[0].patient.name); // 只用姓氏稱呼，不放全名
  });
});

describe('LINE Webhook', () => {
  const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('base64');

  it('簽章不符直接拒絕', async () => {
    const body = JSON.stringify({ events: [] });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/line/webhook/demo-yangben',
      headers: { 'content-type': 'application/json', 'x-line-signature': sign('tampered') },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
  });

  it('病患封鎖官方帳號（unfollow）後停止推播', async () => {
    const binding = await withTenant(db, yangbenId, (tx) =>
      tx.lineBinding.findFirstOrThrow({ where: { unboundAt: null, lineUserId: 'Uquestion' } }),
    );
    const body = JSON.stringify({
      events: [{ type: 'unfollow', source: { userId: 'Uquestion' } }],
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/line/webhook/demo-yangben',
      headers: { 'content-type': 'application/json', 'x-line-signature': sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    const after = await withTenant(db, yangbenId, (tx) =>
      tx.lineBinding.findUniqueOrThrow({ where: { id: binding.id } }),
    );
    expect(after.blockedAt).toBeTruthy();
    const care = await health('POST', `/patients/${binding.patientId}/line/messages`, {
      text: '最近睡得好嗎？',
    });
    expect(care.body.delivery).toBe('not_bound');
  });
});
