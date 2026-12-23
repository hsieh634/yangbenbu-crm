import { createHash, randomBytes } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { cleanupDemoVisitorData, withTenant } from '@yangbenbu/db';
import { demoBoundLineUserId, type SmartAppCreated } from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetEnvCache } from '../src/config/env';
import { fhirBaseUrl } from '../src/modules/fhir/fhir-base-url';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let frontDesk: Caller;
let qingheAdmin: Caller;
let patient: Caller;
let patientId: string;
let otherPatientId: string;
let publicApp: SmartAppCreated;
let confidentialApp: SmartAppCreated;

const REDIRECT = 'https://app.example.com/callback';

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

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** App 把病患導到授權端點；回傳 302 的目的地 */
async function authorize(params: Record<string, string>) {
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/smart/authorize?${new URLSearchParams(params).toString()}`,
  });
  return {
    status: res.statusCode,
    location: res.headers.location as string | undefined,
    body: res.body,
  };
}

function authParams(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: 'launch/patient patient/Patient.rs patient/Observation.rs offline_access openid',
    state: 'xyz123',
    aud: fhirBaseUrl(),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...extra,
  };
}

async function token(form: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/smart/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    payload: new URLSearchParams(form).toString(),
  });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

function fhir(accessToken: string, path: string) {
  return app.inject({
    method: 'GET',
    url: `/api/v1/fhir/${path}`,
    headers: { authorization: `Bearer ${accessToken}` },
  });
}

/** 完整流程：授權 → 病患同意 → 換 token */
async function fullFlow(app_: SmartAppCreated, who: Caller = patient, scope?: string) {
  const { verifier, challenge } = pkce();
  const a = await authorize(authParams(app_.clientId, challenge, scope ? { scope } : {}));
  expect(a.status).toBe(302);
  const request = new URL(a.location!).searchParams.get('request')!;
  const decision = await who('POST', '/me/smart/decision', { request, approve: true });
  expect(decision.status).toBe(200);
  const code = new URL(decision.body.redirect).searchParams.get('code')!;
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    client_id: app_.clientId,
  };
  if (app_.clientSecret) form.client_secret = app_.clientSecret;
  return token(form);
}

beforeAll(async () => {
  process.env.DEMO_MODE = 'true';
  resetEnvCache();
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  admin = as(app, await login(app, ACCOUNTS.admin));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  qingheAdmin = as(app, await login(app, ACCOUNTS.adminQinghe));
  patient = await demoLogin('bound');
  await withTenant(db, yangbenId, async (tx) => {
    const binding = await tx.lineBinding.findFirstOrThrow({
      where: { lineUserId: demoBoundLineUserId('demo-yangben'), unboundAt: null },
    });
    patientId = binding.patientId;
    otherPatientId = (
      await tx.patient.findFirstOrThrow({ where: { deletedAt: null, id: { not: patientId } } })
    ).id;
  });

  publicApp = (
    await admin('POST', '/integration/smart-apps', {
      name: '健康日記 App',
      redirectUris: [REDIRECT],
      scopes: ['patient/Patient.rs', 'patient/Observation.rs', 'offline_access'],
    })
  ).body;
  confidentialApp = (
    await admin('POST', '/integration/smart-apps', {
      name: '保險試算',
      redirectUris: [REDIRECT],
      confidential: true,
      scopes: ['patient/Patient.rs'],
    })
  ).body;
});

afterAll(async () => {
  await db.smartApp.updateMany({ where: { clinicId: yangbenId }, data: { revokedAt: new Date() } });
  process.env.DEMO_MODE = 'false';
  resetEnvCache();
  await app.close();
});

describe('App 註冊', () => {
  it('只有管理者能註冊；公開用戶端沒有密鑰，機密用戶端的密鑰只顯示一次', async () => {
    expect(publicApp.clientId).toMatch(/^smart_/);
    expect(publicApp.clientSecret).toBeNull();
    expect(confidentialApp.clientSecret).toMatch(/^ybss_/);
    const list = await admin('GET', '/integration/smart-apps');
    expect(list.body.find((a: { id: string }) => a.id === confidentialApp.id)).not.toHaveProperty(
      'clientSecret',
    );
    expect((await frontDesk('GET', '/integration/smart-apps')).status).toBe(403);
    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'smart.app.create', resourceId: publicApp.id },
      }),
    );
    expect(audit).not.toBeNull();
  });

  it('導向網址必須是 https（或本機 http）', async () => {
    const bad = await admin('POST', '/integration/smart-apps', {
      name: 'x',
      redirectUris: ['http://evil.example.com/cb'],
      scopes: ['patient/Patient.rs'],
    });
    expect(bad.status).toBe(400);
  });

  it('探索文件與 CapabilityStatement 列出授權端點', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/fhir/.well-known/smart-configuration',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      authorization_endpoint: expect.stringMatching(/\/api\/v1\/smart\/authorize$/),
      code_challenge_methods_supported: ['S256'],
    });
    const cap = await app.inject({ method: 'GET', url: '/api/v1/fhir/metadata' });
    expect(JSON.stringify(cap.json().rest[0].security)).toContain('SMART-on-FHIR');
  });
});

describe('授權流程', () => {
  it('client_id 或 redirect_uri 不正確：顯示錯誤，不導回 App', async () => {
    const { challenge } = pkce();
    const a = await authorize(authParams('smart_unknown', challenge));
    expect(a.status).toBe(400);
    expect(a.location).toBeUndefined();
    const b = await authorize(
      authParams(publicApp.clientId, challenge, { redirect_uri: 'https://evil.example.com/cb' }),
    );
    expect(b.status).toBe(400);
  });

  it('缺少 PKCE 或 aud 不符：導回 App 並帶錯誤與 state', async () => {
    const noPkce = await authorize(
      authParams(publicApp.clientId, 'x', { code_challenge_method: 'plain' }),
    );
    expect(noPkce.status).toBe(302);
    const url = new URL(noPkce.location!);
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(url.searchParams.get('error')).toBe('invalid_request');
    expect(url.searchParams.get('state')).toBe('xyz123');
    const { challenge } = pkce();
    const wrongAud = await authorize(
      authParams(publicApp.clientId, challenge, { aud: 'https://other.example.com/fhir' }),
    );
    expect(new URL(wrongAud.location!).searchParams.get('error')).toBe('invalid_request');
  });

  it('同意畫面只顯示 App 註冊範圍內的資料；病患拒絕時導回 access_denied', async () => {
    const { challenge } = pkce();
    const a = await authorize(
      authParams(publicApp.clientId, challenge, {
        scope: 'launch/patient patient/*.read',
      }),
    );
    const request = new URL(a.location!).searchParams.get('request')!;
    expect(a.location).toContain('/liff/demo-yangben/authorize?request=');
    const info = await patient('GET', `/me/smart/request?request=${encodeURIComponent(request)}`);
    expect(info.body).toMatchObject({
      appName: '健康日記 App',
      resources: ['Patient', 'Observation'],
      offline: false,
      redirectHost: 'app.example.com',
    });
    const deny = await patient('POST', '/me/smart/decision', { request, approve: false });
    expect(new URL(deny.body.redirect).searchParams.get('error')).toBe('access_denied');
  });

  it('其他診所的 App 不能由這家診所的病患授權', async () => {
    const other = await qingheAdmin('POST', '/integration/smart-apps', {
      name: '別家診所 App',
      redirectUris: [REDIRECT],
      scopes: ['patient/Patient.rs'],
    });
    const { challenge } = pkce();
    const a = await authorize(authParams(other.body.clientId, challenge));
    const request = new URL(a.location!).searchParams.get('request')!;
    const res = await patient('POST', '/me/smart/decision', { request, approve: true });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CLINIC_MISMATCH');
  });
});

describe('Token 與資料存取', () => {
  it('完整流程：取得 token 後只能讀取病患本人的資料', async () => {
    const t = await fullFlow(publicApp);
    expect(t.status).toBe(200);
    expect(t.headers['cache-control']).toBe('no-store');
    expect(t.body).toMatchObject({
      token_type: 'Bearer',
      patient: patientId,
      access_token: expect.stringMatching(/^ybs_/),
      refresh_token: expect.any(String),
    });
    expect(t.body.scope).not.toContain('openid');
    const access = t.body.access_token as string;

    const self = await fhir(access, `Patient/${patientId}`);
    expect(self.statusCode).toBe(200);
    expect(self.json().id).toBe(patientId);
    // 不含完整身分證字號
    expect(JSON.stringify(self.json())).not.toMatch(/[A-Z][12]\d{8}/);

    expect((await fhir(access, `Patient/${otherPatientId}`)).statusCode).toBe(404);
    const search = await fhir(access, 'Patient');
    expect(search.json().entry.map((e: { resource: { id: string } }) => e.resource.id)).toEqual([
      patientId,
    ]);
    // 未指定病患：預設本人；指定其他病患：查無資料
    expect((await fhir(access, 'Observation')).statusCode).toBe(200);
    const others = await fhir(access, `Observation?patient=${otherPatientId}`);
    expect(others.json().total).toBe(0);
    expect((await fhir(access, `Patient/${otherPatientId}/$everything`)).statusCode).toBe(404);
    const everything = await fhir(access, `Patient/${patientId}/$everything`);
    expect(everything.statusCode).toBe(200);
    const types = new Set(
      everything
        .json()
        .entry.map((e: { resource: { resourceType: string } }) => e.resource.resourceType),
    );
    // 沒有授權看診紀錄
    expect(types.has('Encounter')).toBe(false);
    expect((await fhir(access, `Encounter?patient=${patientId}`)).statusCode).toBe(403);

    // 稽核：操作人是病患本人，並標示 App
    const log = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'fhir.read', resourceId: patientId, actorPatientId: patientId },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(log?.actorStaffId).toBeNull();
    expect(log?.metadata).toMatchObject({ smartApp: { name: '健康日記 App' } });
  });

  it('不能使用 Bulk Data、匯入與其他 API', async () => {
    const access = (await fullFlow(publicApp)).body.access_token as string;
    const bulk = await app.inject({
      method: 'GET',
      url: '/api/v1/fhir/$export',
      headers: { authorization: `Bearer ${access}`, prefer: 'respond-async' },
    });
    expect(bulk.statusCode).toBe(403);
    const imp = await app.inject({
      method: 'POST',
      url: '/api/v1/imports/patients/preview',
      headers: { authorization: `Bearer ${access}` },
      payload: { csv: 'a' },
    });
    expect(imp.statusCode).toBe(403);
    const other = await app.inject({
      method: 'GET',
      url: '/api/v1/patients',
      headers: { authorization: `Bearer ${access}` },
    });
    expect(other.statusCode).toBe(403);
    // 病患授權的 App 只能讀，不能使用 HIS 回寫
    const write = await app.inject({
      method: 'POST',
      url: '/api/v1/fhir/Observation',
      headers: { authorization: `Bearer ${access}` },
      payload: { resourceType: 'Observation' },
    });
    expect(write.statusCode).toBe(403);
  });

  it('PKCE 驗證碼錯誤、redirect_uri 不符、授權碼重複使用都會失敗；重複使用會撤銷已發的 token', async () => {
    const { verifier, challenge } = pkce();
    const a = await authorize(authParams(publicApp.clientId, challenge));
    const request = new URL(a.location!).searchParams.get('request')!;
    const d = await patient('POST', '/me/smart/decision', { request, approve: true });
    const code = new URL(d.body.redirect).searchParams.get('code')!;
    const base = { grant_type: 'authorization_code', code, client_id: publicApp.clientId };

    const wrongVerifier = await token({
      ...base,
      redirect_uri: REDIRECT,
      code_verifier: pkce().verifier,
    });
    expect(wrongVerifier.status).toBe(400);
    expect(wrongVerifier.body.error).toBe('invalid_grant');
    const wrongRedirect = await token({
      ...base,
      redirect_uri: 'https://app.example.com/other',
      code_verifier: verifier,
    });
    expect(wrongRedirect.body.error).toBe('invalid_grant');

    const ok = await token({ ...base, redirect_uri: REDIRECT, code_verifier: verifier });
    expect(ok.status).toBe(200);
    expect((await fhir(ok.body.access_token, `Patient/${patientId}`)).statusCode).toBe(200);
    const replay = await token({ ...base, redirect_uri: REDIRECT, code_verifier: verifier });
    expect(replay.body.error).toBe('invalid_grant');
    expect((await fhir(ok.body.access_token, `Patient/${patientId}`)).statusCode).toBe(401);
  });

  it('機密用戶端需要密鑰（Basic 驗證）', async () => {
    const noSecret = await fullFlow(
      { ...confidentialApp, clientSecret: null },
      patient,
      'launch/patient patient/Patient.rs',
    );
    expect(noSecret.status).toBe(401);
    expect(noSecret.body.error).toBe('invalid_client');

    const { verifier, challenge } = pkce();
    const a = await authorize(
      authParams(confidentialApp.clientId, challenge, {
        scope: 'launch/patient patient/Patient.rs',
      }),
    );
    const request = new URL(a.location!).searchParams.get('request')!;
    const d = await patient('POST', '/me/smart/decision', { request, approve: true });
    const code = new URL(d.body.redirect).searchParams.get('code')!;
    const basic = Buffer.from(
      `${confidentialApp.clientId}:${confidentialApp.clientSecret}`,
    ).toString('base64');
    const ok = await token(
      { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier },
      { authorization: `Basic ${basic}` },
    );
    expect(ok.status).toBe(200);
    // 沒有申請 offline_access：沒有 refresh token
    expect(ok.body.refresh_token).toBeUndefined();
  });

  it('refresh token 輪替；舊的 refresh token 再被使用時撤銷整個授權的 token', async () => {
    const t = await fullFlow(publicApp);
    const r1 = await token({
      grant_type: 'refresh_token',
      refresh_token: t.body.refresh_token,
      client_id: publicApp.clientId,
    });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(t.body.refresh_token);
    expect((await fhir(r1.body.access_token, `Patient/${patientId}`)).statusCode).toBe(200);

    const reuse = await token({
      grant_type: 'refresh_token',
      refresh_token: t.body.refresh_token,
      client_id: publicApp.clientId,
    });
    expect(reuse.body.error).toBe('invalid_grant');
    expect((await fhir(r1.body.access_token, `Patient/${patientId}`)).statusCode).toBe(401);
    const r2 = await token({
      grant_type: 'refresh_token',
      refresh_token: r1.body.refresh_token,
      client_id: publicApp.clientId,
    });
    expect(r2.body.error).toBe('invalid_grant');
  });

  it('跨網域：FHIR 與 token 端點允許 CORS，不帶 cookie', async () => {
    const pre = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/smart/token',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'POST',
      },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('*');
    expect(pre.headers['access-control-allow-credentials']).toBeUndefined();
    const t = await app.inject({
      method: 'POST',
      url: '/api/v1/smart/token',
      headers: {
        origin: 'https://app.example.com',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: 'grant_type=refresh_token&refresh_token=nope&client_id=' + publicApp.clientId,
    });
    // 不被 Origin 檢查擋下（BAD_ORIGIN），而是正常的 OAuth 錯誤
    expect(t.statusCode).toBe(400);
    expect(t.json().error).toBe('invalid_grant');
    // 其他寫入 API 仍檢查 Origin
    const other = await app.inject({
      method: 'POST',
      url: '/api/v1/me/smart/decision',
      headers: { origin: 'https://app.example.com' },
      payload: {},
    });
    expect(other.statusCode).toBe(403);
  });
});

describe('撤銷', () => {
  it('病患可以看到並撤銷已授權的 App', async () => {
    const t = await fullFlow(publicApp);
    const grants = await patient('GET', '/me/smart/grants');
    const grant = grants.body.find((g: { appName: string }) => g.appName === '健康日記 App');
    expect(grant).toMatchObject({ resources: ['Patient', 'Observation'], offline: true });
    expect((await patient('DELETE', `/me/smart/grants/${grant.id}`)).status).toBe(204);
    expect((await fhir(t.body.access_token, `Patient/${patientId}`)).statusCode).toBe(401);
    const refreshed = await token({
      grant_type: 'refresh_token',
      refresh_token: t.body.refresh_token,
      client_id: publicApp.clientId,
    });
    expect(refreshed.body.error).toBe('invalid_grant');
    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'smart.grant.revoke', actorPatientId: patientId },
      }),
    );
    expect(audit).not.toBeNull();
  });

  it('App 可以用 revoke 端點撤銷 token（RFC 7009）', async () => {
    const t = await fullFlow(publicApp);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/smart/revoke',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        token: t.body.access_token,
        client_id: publicApp.clientId,
      }).toString(),
    });
    expect(res.statusCode).toBe(200);
    expect((await fhir(t.body.access_token, `Patient/${patientId}`)).statusCode).toBe(401);
  });

  it('病患解除綁定：先前授權的 App 失效', async () => {
    const fresh = await demoLogin('new');
    const hints = await app.inject({ method: 'GET', url: '/api/v1/me/demo-hints/demo-yangben' });
    const hint = hints.json()[0] as { phone: string; birthDate: string };
    expect(
      (
        await fresh('POST', '/me/bind', {
          phone: hint.phone,
          birthDate: hint.birthDate,
          consent: true,
        })
      ).status,
    ).toBe(200);
    const t = await fullFlow(publicApp, fresh);
    expect(t.status).toBe(200);
    expect((await fhir(t.body.access_token, `Patient/${t.body.patient}`)).statusCode).toBe(200);
    expect((await fresh('POST', '/me/unbind')).status).toBe(204);
    expect((await fhir(t.body.access_token, `Patient/${t.body.patient}`)).statusCode).toBe(401);
  });

  it('管理者停用 App：所有 token 立即失效；示範站 24 小時後自動停用試用者註冊的 App', async () => {
    const t = await fullFlow(publicApp);
    const extra = await admin('POST', '/integration/smart-apps', {
      name: '短期 App',
      redirectUris: [REDIRECT],
      scopes: ['patient/Patient.rs'],
    });
    expect((await admin('DELETE', `/integration/smart-apps/${publicApp.id}`)).status).toBe(204);
    expect((await fhir(t.body.access_token, `Patient/${patientId}`)).statusCode).toBe(401);
    const { challenge } = pkce();
    expect((await authorize(authParams(publicApp.clientId, challenge))).status).toBe(400);

    const result = await cleanupDemoVisitorData(
      db,
      yangbenId,
      new Date(Date.now() + 25 * 3_600_000),
    );
    expect(result.revokedSmartApps).toBeGreaterThanOrEqual(1);
    const row = await db.smartApp.findUniqueOrThrow({ where: { id: extra.body.id } });
    expect(row.revokedAt).not.toBeNull();
  });
});
