import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { cleanupDemoVisitorData, withTenant } from '@yangbenbu/db';
import {
  CONSTITUTION_QUESTIONNAIRE,
  TWCORE_QUESTIONNAIRE_URL_EXT,
  type Answers,
} from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetEnvCache } from '../src/config/env';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let doctor: Caller;
let frontDesk: Caller;
let health: Caller;
let qingheAdmin: Caller;
let patientId: string;
let patientChartNo: string;
let apiKey: string;
let apiKeyId: string;

const FHIR = 'application/fhir+json';

/** 以 API 金鑰呼叫（不帶 cookie） */
async function withKey(url: string, key = apiKey) {
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${key}` },
  });
  return { status: res.statusCode, type: String(res.headers['content-type']), body: res.json() };
}

function answers(): Answers {
  const a: Answers = {};
  for (const q of CONSTITUTION_QUESTIONNAIRE.questions) a[q.id] = 2;
  return a;
}

beforeAll(async () => {
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  admin = as(app, await login(app, ACCOUNTS.admin));
  doctor = as(app, await login(app, ACCOUNTS.doctor));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  health = as(app, await login(app, ACCOUNTS.health));
  qingheAdmin = as(app, await login(app, ACCOUNTS.adminQinghe));
  const p = (await frontDesk('GET', '/patients?pageSize=20&page=2')).body.items[3];
  patientId = p.id;
  patientChartNo = p.chartNo;

  // 準備各類資料：聯絡資料、健康數據（含血壓）、問卷、領藥
  expect(
    (
      await frontDesk('PATCH', `/patients/${patientId}`, {
        address: '台北市中正區測試路 1 號',
        email: 'fhir-test@example.com',
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await health('POST', `/patients/${patientId}/observations`, {
        type: 'BLOOD_PRESSURE',
        value: 128,
        value2: 82,
      })
    ).status,
  ).toBe(201);
  expect(
    (await health('POST', `/patients/${patientId}/observations`, { type: 'WEIGHT', value: 61.5 }))
      .status,
  ).toBe(201);
  const templates = (await frontDesk('GET', '/questionnaire-templates')).body as {
    id: string;
    code: string;
  }[];
  expect(
    (
      await frontDesk('POST', `/patients/${patientId}/questionnaire-responses`, {
        templateId: templates.find((t) => t.code === 'TCM_CONSTITUTION')!.id,
        answers: answers(),
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await doctor('POST', `/patients/${patientId}/dispenses`, {
        name: '科學中藥 7 日份',
        days: 7,
        hisRxNo: 'RX-001',
      })
    ).status,
  ).toBe(201);
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe('FHIR：CapabilityStatement 與錯誤格式', () => {
  it('metadata 不需登入，宣告 FHIR R4 與臺灣核心 profile', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/fhir/metadata' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain(FHIR);
    const body = res.json();
    expect(body.resourceType).toBe('CapabilityStatement');
    expect(body.fhirVersion).toBe('4.0.1');
    const patient = body.rest[0].resource.find((r: { type: string }) => r.type === 'Patient');
    expect(patient.supportedProfile[0]).toMatch(/twcore.*Patient-twcore$/);
  });

  it('未登入、不支援的資源、找不到的資料都回 OperationOutcome', async () => {
    const anon = await app.inject({ method: 'GET', url: '/api/v1/fhir/Patient' });
    expect(anon.statusCode).toBe(401);
    expect(anon.headers['content-type']).toContain(FHIR);
    expect(anon.json().resourceType).toBe('OperationOutcome');

    const unsupported = await admin('GET', '/fhir/Medication');
    expect(unsupported.status).toBe(404);
    expect(unsupported.body.issue[0].code).toBe('not-found');

    const missing = await admin('GET', '/fhir/Patient/00000000-0000-7000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.resourceType).toBe('OperationOutcome');
  });
});

describe('FHIR：資源內容與權限', () => {
  it('Patient：TW Core profile、病歷號識別碼；一般讀取不輸出完整身分證字號', async () => {
    const res = await doctor('GET', `/fhir/Patient/${patientId}`);
    expect(res.status).toBe(200);
    expect(res.body.meta.profile[0]).toMatch(/Patient-twcore$/);
    expect(res.body.identifier).toEqual([
      expect.objectContaining({
        use: 'official',
        system: 'urn:yangbenbu:demo-yangben:chart-no',
        value: patientChartNo,
        type: expect.objectContaining({
          coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }],
        }),
      }),
    ]);
    expect(['male', 'female', 'other']).toContain(res.body.gender);
    expect(res.body.birthDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.body.address[0].text).toBe('台北市中正區測試路 1 號');
    expect(res.body.telecom.map((t: { system: string }) => t.system)).toEqual(['phone', 'email']);
    expect(res.body.managingOrganization.reference).toBe(`Organization/${yangbenId}`);
    expect(JSON.stringify(res.body)).not.toMatch(/[A-Z][12]\d{8}/);
  });

  it('沒有聯絡資料權限的角色：不輸出地址與 Email', async () => {
    // 健康管理師看不到地址（Phase 0 的欄位權限）
    const res = await health('GET', `/fhir/Patient/${patientId}`);
    expect(res.status).toBe(200);
    expect(res.body.address).toBeUndefined();
    expect(res.body.telecom.map((t: { system: string }) => t.system)).toEqual(['phone']);
  });

  it('Observation：血壓以 LOINC 85354-9 與收縮壓、舒張壓 component 輸出', async () => {
    const res = await doctor('GET', `/fhir/Observation?patient=${patientId}`);
    expect(res.status).toBe(200);
    expect(res.body.type).toBe('searchset');
    const bp = res.body.entry.find(
      (e: { resource: { code: { coding: { code: string }[] } } }) =>
        e.resource.code.coding[0]!.code === '85354-9',
    ).resource;
    expect(bp.meta.profile[0]).toMatch(/Observation-bloodPressure-twcore$/);
    expect(bp.category[0].coding[0].code).toBe('vital-signs');
    expect(
      bp.component.map((c: { code: { coding: { code: string }[] } }) => c.code.coding[0]!.code),
    ).toEqual(['8480-6', '8462-4']);
    expect(bp.component[0].valueQuantity).toMatchObject({
      value: 128,
      system: 'http://unitsofmeasure.org',
      code: 'mm[Hg]',
    });
    expect(bp.valueQuantity).toBeUndefined();

    const weight = await doctor(
      'GET',
      `/fhir/Observation?patient=Patient/${patientId}&code=http://loinc.org|29463-7`,
    );
    expect(weight.body.total).toBe(1);
    expect(weight.body.entry[0].resource.valueQuantity).toMatchObject({ value: 61.5, code: 'kg' });
  });

  it('QuestionnaireResponse：答案解密後依題型輸出，附上體質判定', async () => {
    const res = await doctor('GET', `/fhir/QuestionnaireResponse?patient=${patientId}`);
    expect(res.status).toBe(200);
    const qr = res.body.entry[0].resource;
    expect(qr.questionnaire).toMatch(
      /^urn:yangbenbu:demo-yangben:questionnaire:TCM_CONSTITUTION\|\d+$/,
    );
    expect(qr.item).toHaveLength(CONSTITUTION_QUESTIONNAIRE.questions.length);
    expect(qr.item[0].answer[0].valueInteger).toBe(2);
    expect(qr.text.div).toContain('中醫體質問卷');
  });

  it('Questionnaire：作答附上 TW Core 問卷網址，可取得當時版本的題目', async () => {
    const qr = (await doctor('GET', `/fhir/QuestionnaireResponse?patient=${patientId}`)).body
      .entry[0].resource;
    const ext = qr.extension.find((e: { url: string }) => e.url === TWCORE_QUESTIONNAIRE_URL_EXT);
    expect(ext.url).toBe(TWCORE_QUESTIONNAIRE_URL_EXT);
    const path = ext.valueUri.slice(ext.valueUri.indexOf('/fhir/'));
    expect(path).toMatch(/^\/fhir\/Questionnaire\/[0-9a-f-]{36}-v\d+$/);

    const q = await doctor('GET', path);
    expect(q.status).toBe(200);
    expect(`${q.body.url}|${q.body.version}`).toBe(qr.questionnaire);
    expect(q.body.status).toBe('active');
    expect(q.body.name).toBe('TcmConstitution');
    expect(q.body.title).toContain('中醫體質問卷');
    // 題目與作答一一對應，題型與答案型別一致
    expect(q.body.item.map((i: { linkId: string }) => i.linkId)).toEqual(
      qr.item.map((i: { linkId: string }) => i.linkId),
    );
    expect(q.body.item[0].type).toBe('integer');
    expect(qr.item[0].answer[0].valueInteger).toBeDefined();

    // 以 canonical 搜尋；不存在的版本或別家診所的 canonical 搜不到
    const [canonical, version] = qr.questionnaire.split('|');
    const found = await doctor(
      'GET',
      `/fhir/Questionnaire?url=${encodeURIComponent(qr.questionnaire)}`,
    );
    expect(found.body.total).toBe(1);
    expect(found.body.entry[0].resource.version).toBe(version);
    const none = await doctor(
      'GET',
      `/fhir/Questionnaire?url=${encodeURIComponent(`${canonical}|999`)}`,
    );
    expect(none.body.total).toBe(0);
    const other = await qingheAdmin(
      'GET',
      `/fhir/Questionnaire?url=${encodeURIComponent(canonical)}`,
    );
    expect(other.body.total).toBe(0);
    expect((await qingheAdmin('GET', path)).status).toBe(404);

    // 列出所有問卷（目前版本）
    const list = await frontDesk('GET', '/fhir/Questionnaire');
    expect(list.body.total).toBeGreaterThanOrEqual(2);
  });

  it('Questionnaire：範本改版後，舊作答仍對應到當時的題目', async () => {
    const definition = (text: string) => ({
      questions: [{ id: 'q1', text, type: 'scale', min: 1, max: 5, required: true }],
      scoring: { method: 'none' },
    });
    const created = await admin('POST', '/questionnaire-templates', {
      code: 'FHIR_VERSION_TEST',
      name: '改版測試問卷',
      definition: definition('第一版題目'),
      isActive: true,
    });
    expect(created.status).toBe(201);
    expect(
      (
        await frontDesk('POST', `/patients/${patientId}/questionnaire-responses`, {
          templateId: created.body.id,
          answers: { q1: 4 },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin('PATCH', `/questionnaire-templates/${created.body.id}`, {
          code: 'FHIR_VERSION_TEST',
          name: '改版測試問卷',
          definition: definition('第二版題目'),
          isActive: true,
        })
      ).status,
    ).toBe(200);

    const v1 = await doctor('GET', `/fhir/Questionnaire/${created.body.id}-v1`);
    expect(v1.body.status).toBe('retired');
    expect(v1.body.item[0].text).toBe('第一版題目');
    const v2 = await doctor('GET', `/fhir/Questionnaire/${created.body.id}-v2`);
    expect(v2.body.status).toBe('active');
    expect(v2.body.item[0].text).toBe('第二版題目');
    expect((await doctor('GET', `/fhir/Questionnaire/${created.body.id}-v3`)).status).toBe(404);

    // $everything 附上作答當時版本的問卷定義
    const all = await doctor('GET', `/fhir/Patient/${patientId}/$everything`);
    const qs = all.body.entry
      .map((e: { resource: { resourceType: string; id: string } }) => e.resource)
      .filter((r: { resourceType: string }) => r.resourceType === 'Questionnaire')
      .map((r: { id: string }) => r.id);
    expect(qs).toContain(`${created.body.id}-v1`);
    expect(qs).not.toContain(`${created.body.id}-v2`);

    // 停用測試用範本，不影響其他測試的範本清單
    expect(
      (
        await admin('PATCH', `/questionnaire-templates/${created.body.id}`, {
          code: 'FHIR_VERSION_TEST',
          name: '改版測試問卷',
          definition: definition('第二版題目'),
          isActive: false,
        })
      ).status,
    ).toBe(200);
  });

  it('MedicationDispense：給藥天數與 HIS 處方號', async () => {
    const res = await doctor('GET', `/fhir/MedicationDispense?patient=${patientId}`);
    const md = res.body.entry[0].resource;
    expect(md.meta.profile[0]).toMatch(/MedicationDispense-twcore$/);
    expect(md.status).toBe('completed');
    expect(md.daysSupply).toMatchObject({ value: 7, code: 'd' });
    expect(md.identifier[0].value).toBe('RX-001');
  });

  it('資源層級的權限：櫃檯不能讀健康數據', async () => {
    const res = await frontDesk('GET', `/fhir/Observation?patient=${patientId}`);
    expect(res.status).toBe(403);
    expect(res.body.resourceType).toBe('OperationOutcome');
    expect(res.body.issue[0].code).toBe('forbidden');
  });

  it('其他資源一律需要指定病患', async () => {
    const res = await doctor('GET', '/fhir/Encounter');
    expect(res.status).toBe(400);
  });

  it('$everything：依權限過濾資源類型，櫃檯拿不到健康數據', async () => {
    const full = await doctor('GET', `/fhir/Patient/${patientId}/$everything`);
    expect(full.status).toBe(200);
    const types = new Set(
      full.body.entry.map((e: { resource: { resourceType: string } }) => e.resource.resourceType),
    );
    expect([...types]).toEqual(
      expect.arrayContaining([
        'Patient',
        'Organization',
        'Observation',
        'QuestionnaireResponse',
        'MedicationDispense',
      ]),
    );
    expect(full.body.entry[0].search.mode).toBe('match');
    // 醫師具備 patient:read_national_id：匯出類操作才帶完整身分證字號（若有建檔）
    const fd = await frontDesk('GET', `/fhir/Patient/${patientId}/$everything`);
    const fdTypes = fd.body.entry.map(
      (e: { resource: { resourceType: string } }) => e.resource.resourceType,
    );
    expect(fdTypes).not.toContain('Observation');
    expect(fdTypes).not.toContain('QuestionnaireResponse');

    const logs = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findMany({ where: { action: 'fhir.everything', patientId } }),
    );
    expect(logs.length).toBeGreaterThanOrEqual(2);
  });

  it('租戶隔離：別家診所的病患回 404', async () => {
    const res = await qingheAdmin('GET', `/fhir/Patient/${patientId}`);
    expect(res.status).toBe(404);
    const search = await qingheAdmin('GET', `/fhir/Observation?patient=${patientId}`);
    expect(search.body.total).toBe(0);
  });
});

describe('介接 API 金鑰', () => {
  it('只有管理者能建立；完整金鑰只回傳一次，資料庫只存雜湊', async () => {
    expect((await doctor('POST', '/integration/api-keys', { name: 'X' })).status).toBe(403);
    const res = await admin('POST', '/integration/api-keys', { name: 'HIS 介接' });
    expect(res.status).toBe(201);
    apiKey = res.body.key;
    apiKeyId = res.body.id;
    expect(apiKey).toMatch(/^ybk_[A-Za-z0-9_-]{43}$/);
    expect(apiKey.startsWith(res.body.prefix)).toBe(true);

    const row = await db.apiKey.findUniqueOrThrow({ where: { id: apiKeyId } });
    expect(row.keyHash).not.toContain(apiKey);
    const list = await admin('GET', '/integration/api-keys');
    expect(JSON.stringify(list.body)).not.toContain(apiKey);
  });

  it('金鑰可讀 FHIR：唯讀權限，以身分證字號或病歷號搜尋', async () => {
    const res = await withKey(`/fhir/Patient?identifier=${patientChartNo}`);
    expect(res.status).toBe(200);
    expect(res.type).toContain(FHIR);
    expect(res.body.total).toBe(1);
    expect(res.body.entry[0].resource.id).toBe(patientId);

    const obs = await withKey(`/fhir/Observation?patient=${patientId}`);
    expect(obs.status).toBe(200);
    expect(obs.body.total).toBeGreaterThanOrEqual(2);
  });

  it('金鑰不能呼叫 FHIR 以外的 API，也不能做全診所匯出', async () => {
    expect((await withKey('/patients')).status).toBe(401);
    expect((await withKey('/integration/export')).status).toBe(401);
  });

  it('金鑰的存取寫入稽核，標示是哪一把金鑰', async () => {
    const list = await admin('GET', '/audit-logs?action=fhir.&pageSize=50');
    const byKey = list.body.items.find(
      (i: { apiKeyName: string | null }) => i.apiKeyName === 'HIS 介接',
    );
    expect(byKey).toBeTruthy();
    const row = await db.apiKey.findUniqueOrThrow({ where: { id: apiKeyId } });
    expect(row.lastUsedAt).not.toBeNull();
  });

  it('撤銷後立即失效', async () => {
    expect((await admin('DELETE', `/integration/api-keys/${apiKeyId}`)).status).toBe(204);
    const res = await withKey('/fhir/Patient');
    expect(res.status).toBe(401);
    expect(res.body.issue[0].details.coding[0].code).toBe('INVALID_API_KEY');
  });

  it('別家診所看不到、也撤銷不了這把金鑰', async () => {
    const list = await qingheAdmin('GET', '/integration/api-keys');
    expect(list.body.find((k: { id: string }) => k.id === apiKeyId)).toBeUndefined();
    expect((await qingheAdmin('DELETE', `/integration/api-keys/${apiKeyId}`)).status).toBe(404);
  });
});

describe('全診所匯出', () => {
  it('管理者可下載 collection Bundle，並寫入稽核', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/integration/export',
      headers: { cookie: await login(app, ACCOUNTS.admin) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(
      /attachment; filename="yangbenbu-fhir-\d{8}\.json"/,
    );
    const bundle = res.json();
    expect(bundle.type).toBe('collection');
    expect(bundle.meta.profile[0]).toMatch(/Bundle-twcore$/);
    const patients = bundle.entry.filter(
      (e: { resource: { resourceType: string } }) => e.resource.resourceType === 'Patient',
    );
    expect(patients.length).toBeGreaterThan(10);
    // 每筆 fullUrl 唯一
    const urls = bundle.entry.map((e: { fullUrl: string }) => e.fullUrl);
    expect(new Set(urls).size).toBe(urls.length);
    const logs = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.count({ where: { action: 'fhir.export' } }),
    );
    expect(logs).toBe(1);
  });

  it('沒有匯出權限的角色不能匯出', async () => {
    expect((await doctor('GET', '/integration/export')).status).toBe(403);
  });
});

describe('HIS 病患名單匯入', () => {
  const header = '病歷號,姓名,性別,出生日期,手機,身分證字號,地址,過敏';

  it('預覽：辨識民國生日、由身分證判斷性別、比對既有病患、標出錯誤', async () => {
    const csv = [
      header,
      'H90001,匯入甲,男,75/03/02,0912000001,,台北市大安區,',
      ',匯入乙,,0800615,0912000002,A223456781,,盤尼西林',
      `${patientChartNo},同名不同人,女,1990-01-01,0912000003,,新地址,`,
      'H90002,壞資料,女,75/13/40,12,,,',
      'H90001,重複,男,1980-01-01,0912000004,,,',
    ].join('\r\n');
    const res = await admin('POST', '/imports/patients/preview', { csv, updateExisting: true });
    expect(res.status).toBe(200);
    expect(res.body.missingColumns).toEqual([]);
    const rows = res.body.rows as {
      line: number;
      action: string;
      chartNo: string;
      messages: string[];
    }[];
    expect(rows.map((r) => r.action)).toEqual(['create', 'create', 'update', 'error', 'error']);
    expect(rows[1]!.messages[0]).toMatch(/^自動編號 P\d{5}$/);
    expect(rows[2]!.messages.join()).toMatch(/姓名不同/);
    expect(rows[3]!.messages.join()).toMatch(/生日「75\/13\/40」無法辨識/);
    expect(rows[4]!.messages.join()).toMatch(/病歷號與第 2 列重複/);
    expect(res.body.totals).toEqual({ create: 2, update: 1, skip: 0, error: 2 });

    // 預覽不寫入
    expect(
      await withTenant(db, yangbenId, (tx) => tx.patient.count({ where: { chartNo: 'H90001' } })),
    ).toBe(0);
  });

  it('缺少必要欄位時列出缺哪些欄位', async () => {
    const res = await admin('POST', '/imports/patients/preview', { csv: '姓名,性別\n王小明,男' });
    expect(res.body.missingColumns.map((c: { label: string }) => c.label)).toEqual([
      '生日',
      '電話',
    ]);
    const run = await admin('POST', '/imports/patients', { csv: '姓名,性別\n王小明,男' });
    expect(run.status).toBe(400);
    expect(run.body.code).toBe('IMPORT_MISSING_COLUMNS');
  });

  it('匯入：新增、更新聯絡資料（不改姓名）、略過錯誤列；身分證與過敏加密儲存', async () => {
    const csv = [
      header,
      'H90011,匯入丙,女,民國80年5月6日,0912000011,B123456780,高雄市,花生',
      `${patientChartNo},不應改名,女,1990-01-01,0912999999,,,`,
      'H90012,壞資料,X,1990-01-01,0912000012,,,',
    ].join('\n');
    const before = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findUniqueOrThrow({ where: { id: patientId } }),
    );
    const res = await admin('POST', '/imports/patients', { csv, updateExisting: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ created: 1, updated: 1, skipped: 0, failed: 1 });

    const [created, updated] = await withTenant(db, yangbenId, (tx) =>
      Promise.all([
        tx.patient.findFirstOrThrow({ where: { chartNo: 'H90011' } }),
        tx.patient.findUniqueOrThrow({ where: { id: patientId } }),
      ]),
    );
    expect(created.birthDate.toISOString().slice(0, 10)).toBe('1991-05-06');
    expect(created.gender).toBe('FEMALE');
    expect(created.source).toBe('HIS 匯入');
    expect(created.nationalIdEnc).toMatch(/^v2:/);
    expect(created.nationalIdEnc).not.toContain('B123456780');
    expect(created.allergiesEnc).toMatch(/^v2:/);
    expect(created.hasAllergy).toBe(true);
    expect(updated.name).toBe(before.name);
    expect(updated.phone).toBe('0912999999');

    const log = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirstOrThrow({
        where: { action: 'patient.import' },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(log.metadata).toMatchObject({
      created: 1,
      updated: 1,
      failed: 1,
      createdChartNos: ['H90011'],
    });
    expect(JSON.stringify(log.metadata)).not.toContain('匯入丙');
  });

  it('再匯入一次同一份檔案（不更新既有）：全部略過，不會重複建檔', async () => {
    const csv = [header, 'H90011,匯入丙,女,1991-05-06,0912000011,B123456780,,'].join('\n');
    const res = await admin('POST', '/imports/patients', { csv, updateExisting: false });
    expect(res.body).toEqual({ created: 0, updated: 0, skipped: 1, failed: 0 });
    // 只靠身分證字號也比對得到（病歷號不同）
    const byId = await admin('POST', '/imports/patients/preview', {
      csv: [header, 'Z1,匯入丙,女,1991-05-06,0912000011,B123456780,,'].join('\n'),
    });
    expect(byId.body.rows[0]).toMatchObject({ action: 'skip', matchedChartNo: 'H90011' });
  });

  it('只有管理者可以匯入', async () => {
    expect((await frontDesk('POST', '/imports/patients/preview', { csv: header })).status).toBe(
      403,
    );
  });
});

describe('匯入：已刪除病患', () => {
  it('身分證字號屬於已刪除的病患：該列標示錯誤，其他列照常匯入', async () => {
    const header = '病歷號,姓名,性別,出生日期,手機,身分證字號';
    // 先建一位再刪除
    const created = await admin('POST', '/imports/patients', {
      csv: [header, 'H90501,將刪除,男,1980-01-01,0912000501,C123456781'].join('\n'),
    });
    expect(created.body.created).toBe(1);
    const p = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findFirstOrThrow({ where: { chartNo: 'H90501' } }),
    );
    expect((await admin('DELETE', `/patients/${p.id}`)).status).toBe(204);

    const res = await admin('POST', '/imports/patients', {
      csv: [
        header,
        'H90502,同一人,男,1980-01-01,0912000501,C123456781',
        'H90503,別人,女,1981-01-01,0912000503,',
      ].join('\n'),
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ created: 1, updated: 0, skipped: 0, failed: 1 });
  });
});

describe('公開示範站', () => {
  beforeAll(() => {
    process.env.DEMO_MODE = 'true';
    resetEnvCache();
  });
  afterAll(() => {
    process.env.DEMO_MODE = 'false';
    resetEnvCache();
  });

  it('每次最多匯入 100 筆', async () => {
    const header = '姓名,性別,出生日期,手機';
    const rows = Array.from(
      { length: 101 },
      (_, i) => `示範${i},男,1980-01-01,09120${String(i).padStart(5, '0')}`,
    );
    const preview = await admin('POST', '/imports/patients/preview', {
      csv: [header, ...rows].join('\n'),
    });
    expect(preview.body.tooManyRows).toBe(true);
    expect(preview.body.maxRows).toBe(100);
    const run = await admin('POST', '/imports/patients', { csv: [header, ...rows].join('\n') });
    expect(run.status).toBe(400);
    expect(run.body.code).toBe('IMPORT_TOO_MANY_ROWS');
  });

  it('金鑰滿額時自動撤銷最舊的一把，不會擋住下一位試用者', async () => {
    const created: string[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await admin('POST', '/integration/api-keys', { name: `試用 ${i}` });
      expect(res.status).toBe(201);
      created.push(res.body.id);
    }
    const active = await db.apiKey.count({ where: { clinicId: yangbenId, revokedAt: null } });
    expect(active).toBe(10);
    const first = await db.apiKey.findUniqueOrThrow({ where: { id: created[0]! } });
    expect(first.revokedAt).not.toBeNull();
  });

  it('試用者資料保留 24 小時：撤銷金鑰、刪除匯入的病患並釋出病歷號與身分證字號', async () => {
    const header = '病歷號,姓名,性別,出生日期,手機,身分證字號';
    const csv = [header, 'H90601,試用匯入,女,1985-05-05,0912000601,D223456784'].join('\n');
    expect((await admin('POST', '/imports/patients', { csv })).body.created).toBe(1);

    // 還沒滿 24 小時：不清理
    const now = new Date();
    const early = await cleanupDemoVisitorData(db, yangbenId, now);
    expect(early.removedPatients).toBe(0);

    const later = new Date(now.getTime() + 25 * 3_600_000);
    const result = await cleanupDemoVisitorData(db, yangbenId, later);
    expect(result.removedPatients).toBeGreaterThanOrEqual(1);
    expect(result.revokedKeys).toBeGreaterThanOrEqual(1);
    expect(await db.apiKey.count({ where: { clinicId: yangbenId, revokedAt: null } })).toBe(0);

    // 下一位試用者匯入同一份檔案：重新建立，而不是撞到已刪除的資料
    const again = await admin('POST', '/imports/patients', { csv });
    expect(again.body).toEqual({ created: 1, updated: 0, skipped: 0, failed: 0 });
    // 示範種子資料（非匯入）不受影響
    const seeded = await withTenant(db, yangbenId, (tx) =>
      tx.patient.count({ where: { chartNo: 'P00001', deletedAt: null } }),
    );
    expect(seeded).toBe(1);
  });
});
