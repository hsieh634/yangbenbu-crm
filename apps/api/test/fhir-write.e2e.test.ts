import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { cleanupDemoVisitorData, withTenant } from '@yangbenbu/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let frontDesk: Caller;
let doctor: Caller;
let writeKey: string;
let readKey: string;
let readWriteKey: string;
let qingheKey: string;
const pid: Record<'a' | 'b' | 'c' | 'd', string> = { a: '', b: '', c: '', d: '' };
let config: { doctors: { id: string }[]; services: { id: string; code: string }[] };

const FHIR = 'application/fhir+json';
const CHART = 'urn:yangbenbu:demo-yangben:chart-no';
const VISIT_NO = 'urn:yangbenbu:demo-yangben:his-visit-no';
const HIS = 'https://his.example.com/obs';

async function call(
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  key: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1/fhir${url}`,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body ? { 'content-type': FHIR } : {}),
      ...headers,
    },
    payload: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.statusCode, headers: res.headers, body: res.body ? res.json() : undefined };
}

async function createKey(caller: Caller, scopes: string[]) {
  const res = await caller('POST', '/integration/api-keys', {
    name: `HIS ${scopes.join('+')}`,
    scopes,
  });
  expect(res.status).toBe(201);
  return res.body.key as string;
}

function weight(patientRef: object, value: number, extra: object = {}) {
  return {
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: 'http://loinc.org', code: '29463-7' }] },
    subject: patientRef,
    effectiveDateTime: '2026-12-01T10:30:00+08:00',
    valueQuantity: { value, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' },
    ...extra,
  };
}

async function walkIn(patientId: string) {
  const code = config.services.find((s) => s.code === 'ACU')!.id;
  const res = await frontDesk('POST', '/visits', {
    patientId,
    doctorId: config.doctors[0]!.id,
    serviceId: code,
  });
  expect(res.status).toBe(201);
  return res.body.visitId as string;
}

async function moveTo(visitId: string, steps: string[]) {
  for (const to of steps)
    expect((await doctor('POST', `/visits/${visitId}/transition`, { to })).status).toBe(200);
}

beforeAll(async () => {
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  admin = as(app, await login(app, ACCOUNTS.admin));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  doctor = as(app, await login(app, ACCOUNTS.doctor));
  config = (await frontDesk('GET', '/clinic/config')).body;
  await withTenant(db, yangbenId, async (tx) => {
    for (const [k, chartNo] of [
      ['a', 'P00071'],
      ['b', 'P00072'],
      ['c', 'P00073'],
      ['d', 'P00074'],
    ] as const)
      pid[k] = (await tx.patient.findFirstOrThrow({ where: { chartNo } })).id;
  });
  writeKey = await createKey(admin, ['fhir:write']);
  readKey = await createKey(admin, ['fhir:read']);
  readWriteKey = await createKey(admin, ['fhir:read', 'fhir:write']);
  const qinghe = as(app, await login(app, ACCOUNTS.adminQinghe));
  qingheKey = await createKey(qinghe, ['fhir:write']);
});

afterAll(async () => {
  await db.apiKey.updateMany({
    where: { name: { startsWith: 'HIS fhir' } },
    data: { revokedAt: new Date() },
  });
  await app.close();
});

describe('新增健康數據（Observation）', () => {
  it('以 Patient 參照或病歷號建立；來源標示 HIS，畫面上看得到', async () => {
    const res = await call(
      'POST',
      '/Observation',
      writeKey,
      weight({ reference: `Patient/${pid.a}` }, 68.4),
    );
    expect(res.status).toBe(201);
    expect(res.headers.location).toMatch(new RegExp(`/Observation/${res.body.id}$`));
    expect(res.body).toMatchObject({ resourceType: 'Observation', valueQuantity: { value: 68.4 } });

    const byChart = await call(
      'POST',
      '/Observation',
      writeKey,
      weight({ identifier: { system: CHART, value: 'P00071' } }, 68.1),
    );
    expect(byChart.status).toBe(201);
    expect(byChart.body.subject.reference).toBe(`Patient/${pid.a}`);

    const list = await doctor('GET', `/patients/${pid.a}/observations`);
    const his = list.body.filter((o: { source: string }) => o.source === 'HIS');
    expect(his).toHaveLength(2);

    const log = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({ where: { action: 'fhir.create', resourceId: res.body.id } }),
    );
    expect(log?.metadata).toMatchObject({
      interaction: 'create',
      apiKey: { name: 'HIS fhir:write' },
    });
  });

  it('血壓以 component 送收縮壓與舒張壓', async () => {
    const res = await call('POST', '/Observation', writeKey, {
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] },
      subject: { reference: `Patient/${pid.a}` },
      effectiveDateTime: '2026-12-01T10:31:00+08:00',
      component: [
        {
          code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
          valueQuantity: { value: 128, code: 'mm[Hg]' },
        },
        {
          code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] },
          valueQuantity: { value: 82, code: 'mm[Hg]' },
        },
      ],
    });
    expect(res.status).toBe(201);
    expect(
      res.body.component.map((c: { valueQuantity: { value: number } }) => c.valueQuantity.value),
    ).toEqual([128, 82]);
  });

  it('If-None-Exist：同一個 identifier 重送不會重複寫入；未帶標頭重送回 409', async () => {
    const body = weight({ reference: `Patient/${pid.b}` }, 55.2, {
      identifier: [{ system: HIS, value: 'OBS-0001' }],
    });
    const headers = { 'if-none-exist': `identifier=${HIS}|OBS-0001` };
    const first = await call('POST', '/Observation', writeKey, body, headers);
    expect(first.status).toBe(201);
    expect(first.body.identifier).toEqual([{ system: HIS, value: 'OBS-0001' }]);
    const again = await call('POST', '/Observation', writeKey, body, headers);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    const noHeader = await call('POST', '/Observation', writeKey, body);
    expect(noHeader.status).toBe(409);
    expect(noHeader.body.resourceType).toBe('OperationOutcome');

    // 同時送出：只會有一筆
    const body2 = weight({ reference: `Patient/${pid.b}` }, 55.0, {
      identifier: [{ system: HIS, value: 'OBS-0002' }],
    });
    const h2 = { 'if-none-exist': `identifier=${HIS}|OBS-0002` };
    const results = await Promise.all(
      [1, 2, 3].map(() => call('POST', '/Observation', writeKey, body2, h2)),
    );
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    const count = await withTenant(db, yangbenId, (tx) =>
      tx.observation.count({ where: { hisIdentifier: `${HIS}|OBS-0002` } }),
    );
    expect(count).toBe(1);
  });

  it('示範站：回寫的健康數據 24 小時後清除並釋出 identifier，不影響診所自己的紀錄', async () => {
    const chart = { identifier: { system: CHART, value: 'P00072' } };
    const extra = { identifier: [{ system: HIS, value: 'OBS-DEMO' }] };
    const first = await call('POST', '/Observation', writeKey, weight(chart, 55, extra));
    expect(first.status).toBe(201);
    const alive = (where: object) =>
      withTenant(db, yangbenId, (tx) =>
        tx.observation.count({ where: { deletedAt: null, ...where } }),
      );
    const others = await alive({ source: { not: 'HIS' } });
    await withTenant(db, yangbenId, (tx) =>
      tx.observation.updateMany({
        where: { id: first.body.id },
        data: { createdAt: new Date(Date.now() - 25 * 3_600_000) },
      }),
    );
    await cleanupDemoVisitorData(db, yangbenId, new Date());
    expect(await alive({ id: first.body.id })).toBe(0);
    expect(await alive({ source: { not: 'HIS' } })).toBe(others);
    const again = await call('POST', '/Observation', writeKey, weight(chart, 55, extra));
    expect(again.status).toBe(201);
  });

  it('內容不正確回 422 與 OperationOutcome：不支援的代碼、超出範圍、單位不符、未來時間、缺少時區', async () => {
    const ref = { reference: `Patient/${pid.a}` };
    const cases = [
      weight(ref, 60, { code: { coding: [{ system: 'http://loinc.org', code: '0000-0' }] } }),
      weight(ref, 900),
      weight(ref, 60, { valueQuantity: { value: 60, code: 'lb' } }),
      weight(ref, 60, { effectiveDateTime: '2099-01-01T00:00:00+08:00' }),
      weight(ref, 60, { effectiveDateTime: '2026-12-01T10:30:00' }),
      weight(ref, 60, { status: 'preliminary' }),
    ];
    for (const c of cases) {
      const res = await call('POST', '/Observation', writeKey, c);
      expect(res.status).toBe(422);
      expect(res.body.resourceType).toBe('OperationOutcome');
    }
    // If-None-Exist 格式錯誤（缺少 |、編碼不正確）是 422，不是 500
    for (const h of ['identifier=OBS-1', 'identifier=%E0%A4%A', 'code=1|2'])
      expect(
        (await call('POST', '/Observation', writeKey, weight(ref, 60), { 'if-none-exist': h }))
          .status,
      ).toBe(422);
    const missing = await call(
      'POST',
      '/Observation',
      writeKey,
      weight({ reference: 'Patient/00000000-0000-7000-8000-000000000000' }, 60),
    );
    expect(missing.status).toBe(404);
  });

  it('權限：唯讀金鑰不能寫入、回寫金鑰不能讀取、別家診所的病患 404、也不能呼叫匯入', async () => {
    expect(
      (await call('POST', '/Observation', readKey, weight({ reference: `Patient/${pid.a}` }, 60)))
        .status,
    ).toBe(403);
    expect((await call('GET', `/Patient/${pid.a}`, writeKey)).status).toBe(403);
    expect((await call('GET', `/Observation?patient=${pid.a}`, writeKey)).status).toBe(403);
    const other = await call(
      'POST',
      '/Observation',
      qingheKey,
      weight({ reference: `Patient/${pid.a}` }, 60),
    );
    expect(other.status).toBe(404);
    // 管理者不能寫健康數據，也不能用登入身分從這裡繞過
    const staff = await admin(
      'POST',
      '/fhir/Observation',
      weight({ reference: `Patient/${pid.a}` }, 60),
    );
    expect(staff.status).toBe(403);
    expect(staff.body.issue[0].details.coding[0].code).toBe('API_KEY_REQUIRED');
    // 回寫金鑰不能呼叫匯入
    const imp = await app.inject({
      method: 'POST',
      url: '/api/v1/imports/patients/preview',
      headers: { authorization: `Bearer ${writeKey}` },
      payload: { csv: 'a' },
    });
    expect(imp.statusCode).toBe(403);
  });
});

describe('更新就診（Encounter）', () => {
  it('HIS 批價完成：標為完成並填入 HIS 就診序號；看板同步、留下狀態紀錄與稽核', async () => {
    const visitId = await walkIn(pid.c);
    await moveTo(visitId, ['IN_CONSULTATION', 'PENDING_CHECKOUT']);
    const read = await call('GET', `/Encounter/${visitId}`, readWriteKey);
    expect(read.status).toBe(200);
    const etag = read.headers.etag as string;
    expect(etag).toMatch(/^W\/"\d+"$/);

    const res = await call(
      'PUT',
      `/Encounter/${visitId}`,
      readWriteKey,
      {
        ...read.body,
        status: 'finished',
        identifier: [{ system: VISIT_NO, value: 'H20261201-0001' }],
      },
      { 'if-match': etag },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'finished',
      identifier: [{ system: VISIT_NO, value: 'H20261201-0001' }],
    });
    expect(res.headers.etag).not.toBe(etag);

    const visit = await frontDesk('GET', `/visits/${visitId}`);
    expect(visit.body).toMatchObject({ status: 'COMPLETED', hisVisitNo: 'H20261201-0001' });
    const events = await withTenant(db, yangbenId, (tx) =>
      tx.visitEvent.findMany({ where: { visitId }, orderBy: { createdAt: 'asc' } }),
    );
    expect(events.at(-1)).toMatchObject({ toStatus: 'COMPLETED', note: 'HIS 回寫' });
    const log = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({ where: { action: 'fhir.update', resourceId: visitId } }),
    );
    expect(log?.metadata).toMatchObject({ changed: ['identifier', 'status'], to: 'COMPLETED' });

    // 重送同樣內容：沒有變更，不重複記錄
    const again = await call('PUT', `/Encounter/${visitId}`, readWriteKey, res.body);
    expect(again.status).toBe(200);
    const logs = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.count({ where: { action: 'fhir.update', resourceId: visitId } }),
    );
    expect(logs).toBe(1);
  });

  it('If-Match 版本不符（養本簿這邊剛改過）回 412，不會覆蓋', async () => {
    const visitId = await walkIn(pid.d);
    await moveTo(visitId, ['IN_CONSULTATION']);
    const read = await call('GET', `/Encounter/${visitId}`, readWriteKey);
    const stale = read.headers.etag as string;
    // 診所同時把病患移到療程中
    await new Promise((r) => setTimeout(r, 5));
    await moveTo(visitId, ['IN_TREATMENT']);
    const res = await call(
      'PUT',
      `/Encounter/${visitId}`,
      readWriteKey,
      { ...read.body, status: 'finished' },
      { 'if-match': stale },
    );
    expect(res.status).toBe(412);
    expect(res.body.issue[0].details.coding[0].code).toBe('VERSION_CONFLICT');
    expect((await frontDesk('GET', `/visits/${visitId}`)).body.status).toBe('IN_TREATMENT');

    // 不帶 If-Match 也可以（HIS 不支援版本時），狀態機仍然檢查
    const ok = await call('PUT', `/Encounter/${visitId}`, writeKey, {
      resourceType: 'Encounter',
      id: visitId,
      status: 'finished',
    });
    expect(ok.status).toBe(200);
  });

  it('狀態規則：尚未看診不能標為完成、已完成不能取消、不支援的狀態、已有序號不能改、病患不符', async () => {
    const visitId = await walkIn(pid.b);
    const base = { resourceType: 'Encounter', id: visitId };
    const early = await call('PUT', `/Encounter/${visitId}`, writeKey, {
      ...base,
      status: 'finished',
    });
    expect(early.status).toBe(409);
    expect(early.body.issue[0].details.coding[0].code).toBe('INVALID_TRANSITION');
    expect(
      (await call('PUT', `/Encounter/${visitId}`, writeKey, { ...base, status: 'onleave' })).status,
    ).toBe(422);
    expect(
      (
        await call('PUT', `/Encounter/${visitId}`, writeKey, {
          ...base,
          subject: { reference: `Patient/${pid.a}` },
        })
      ).status,
    ).toBe(422);
    expect(
      (await call('PUT', `/Encounter/${visitId}`, writeKey, { ...base, id: pid.a })).status,
    ).toBe(422);

    // 尚未看診：HIS 可以取消（病患在 HIS 端退掛）
    const other = await walkIn(pid.d);
    const ok = await call('PUT', `/Encounter/${other}`, writeKey, {
      resourceType: 'Encounter',
      id: other,
      status: 'cancelled',
    });
    expect(ok.status).toBe(200);
    expect((await frontDesk('GET', `/visits/${other}`)).body.status).toBe('CANCELLED');

    // 已登記服務項目時不行
    const acu = config.services.find((s) => s.code === 'ACU')!.id;
    expect((await doctor('POST', `/visits/${visitId}/services`, { serviceId: acu })).status).toBe(
      201,
    );
    const cancelled = await call('PUT', `/Encounter/${visitId}`, writeKey, {
      ...base,
      status: 'cancelled',
    });
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.issue[0].details.coding[0].code).toBe('HAS_SERVICES');

    const set = await call('PUT', `/Encounter/${visitId}`, writeKey, {
      ...base,
      identifier: [{ system: VISIT_NO, value: 'H-1' }],
    });
    expect(set.status).toBe(200);
    const change = await call('PUT', `/Encounter/${visitId}`, writeKey, {
      ...base,
      identifier: [{ system: VISIT_NO, value: 'H-2' }],
    });
    expect(change.status).toBe(409);
    expect(change.body.issue[0].details.coding[0].code).toBe('HIS_VISIT_NO_CONFLICT');
  });

  it('權限：唯讀金鑰不能更新、別家診所的就診 404', async () => {
    const visit = await withTenant(db, yangbenId, (tx) => tx.visit.findFirstOrThrow({ where: {} }));
    const body = { resourceType: 'Encounter', id: visit.id, status: 'finished' };
    expect((await call('PUT', `/Encounter/${visit.id}`, readKey, body)).status).toBe(403);
    expect((await call('PUT', `/Encounter/${visit.id}`, qingheKey, body)).status).toBe(404);
  });

  it('CapabilityStatement 宣告 Observation 新增與 Encounter 更新', async () => {
    const cap = await app.inject({ method: 'GET', url: '/api/v1/fhir/metadata' });
    const res = cap.json().rest[0].resource as {
      type: string;
      interaction: { code: string }[];
      conditionalCreate?: boolean;
    }[];
    const obs = res.find((r) => r.type === 'Observation')!;
    expect(obs.interaction.map((i) => i.code)).toContain('create');
    expect(obs.conditionalCreate).toBe(true);
    expect(res.find((r) => r.type === 'Encounter')!.interaction.map((i) => i.code)).toContain(
      'update',
    );
  });
});
