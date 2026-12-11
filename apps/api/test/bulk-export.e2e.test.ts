import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { withTenant } from '@yangbenbu/db';
import { type ApiKeyCreated, type BulkExportJobItem, FHIR_SYSTEMS } from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BulkManifest } from '../src/modules/fhir/bulk-export.service';
import {
  ACCOUNTS,
  as,
  clinicIdBySlug,
  db,
  login,
  startApp,
  type Caller,
} from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let adminCookie: string;
let qingheCookie: string;
let frontDeskCookie: string;
let key: ApiKeyCreated;

const BASE = '/api/v1/fhir';
type Who = { cookie?: string; key?: string };

async function call(
  method: 'GET' | 'DELETE',
  url: string,
  who: Who,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: url.startsWith('http') ? new URL(url).pathname + new URL(url).search : url,
    headers: {
      ...(who.cookie ? { cookie: who.cookie } : {}),
      ...(who.key ? { authorization: `Bearer ${who.key}` } : {}),
      ...headers,
    },
  });
  return res;
}

const kickoff = (who: Who, query = '', prefer = 'respond-async') =>
  call('GET', `${BASE}/$export${query}`, who, prefer ? { prefer } : {});

/** 輪詢到完成（背景產生通常不到一秒） */
async function waitManifest(location: string, who: Who): Promise<BulkManifest> {
  for (let i = 0; i < 100; i++) {
    const res = await call('GET', location, who);
    if (res.statusCode === 200) return res.json() as BulkManifest;
    expect(res.statusCode).toBe(202);
    expect(res.headers['retry-after']).toBe('5');
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('匯出逾時');
}

const ndjson = (body: string) =>
  body
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

beforeAll(async () => {
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  adminCookie = await login(app, ACCOUNTS.admin);
  admin = as(app, adminCookie);
  qingheCookie = await login(app, ACCOUNTS.adminQinghe);
  frontDeskCookie = await login(app, ACCOUNTS.frontDesk);
  key = (await admin('POST', '/integration/api-keys', { name: 'Bulk 測試' })).body;
  // 測試資料庫是精簡示範資料，補一筆健康數據
  await withTenant(db, yangbenId, async (tx) => {
    const p = await tx.patient.findFirstOrThrow({ where: { deletedAt: null } });
    await tx.observation.create({
      data: {
        patientId: p.id,
        type: 'WEIGHT',
        value: 58.5,
        observedAt: new Date(),
        note: 'bulk-test',
      },
    });
  });
});

afterAll(async () => {
  await admin('DELETE', `/integration/api-keys/${key.id}`);
  await withTenant(db, yangbenId, async (tx) => {
    await tx.bulkExportJob.deleteMany({});
    await tx.observation.deleteMany({ where: { note: 'bulk-test' } });
  });
  await app.close();
});

describe('FHIR Bulk Data $export', () => {
  it('CapabilityStatement 宣告 export 操作', async () => {
    const res = await call('GET', `${BASE}/metadata`, {});
    const cs = res.json();
    expect(cs.instantiates).toContain(
      'http://hl7.org/fhir/uv/bulkdata/CapabilityStatement/bulk-data',
    );
    expect(cs.rest[0].operation).toEqual([
      { name: 'export', definition: 'http://hl7.org/fhir/uv/bulkdata/OperationDefinition/export' },
    ]);
  });

  it('參數檢查：必須 Prefer: respond-async；_type、_since、_outputFormat 格式', async () => {
    const who = { cookie: adminCookie };
    const noPrefer = await kickoff(who, '', '');
    expect(noPrefer.statusCode).toBe(400);
    expect(noPrefer.json().resourceType).toBe('OperationOutcome');
    expect((await kickoff(who, '?_type=Foo')).statusCode).toBe(400);
    expect((await kickoff(who, '?_since=2026-01-01')).statusCode).toBe(400);
    expect((await kickoff(who, '?_outputFormat=text/csv')).statusCode).toBe(400);
  });

  it('沒有匯出權限的員工不能申請', async () => {
    const res = await kickoff({ cookie: frontDeskCookie });
    expect(res.statusCode).toBe(403);
  });

  it('管理者：申請 → 202 → 輪詢 → 下載 NDJSON（含完整身分證字號）；稽核申請與下載', async () => {
    const who = { cookie: adminCookie };
    const res = await kickoff(who);
    expect(res.statusCode).toBe(202);
    const location = res.headers['content-location'] as string;
    expect(location).toMatch(/\/api\/v1\/fhir\/bulk-status\/[0-9a-f-]{36}$/);

    const manifest = await waitManifest(location, who);
    expect(manifest.requiresAccessToken).toBe(true);
    expect(manifest.request).toMatch(/\/api\/v1\/fhir\/\$export$/);
    const types = manifest.output.map((o) => o.type);
    expect(types).toEqual(expect.arrayContaining(['Patient', 'Organization', 'Observation']));

    const patientOut = manifest.output.find((o) => o.type === 'Patient')!;
    const patientCount = await withTenant(db, yangbenId, (tx) =>
      tx.patient.count({ where: { deletedAt: null } }),
    );
    expect(patientOut.count).toBe(patientCount);
    expect(patientOut.url).toMatch(/\/bulk-files\/[0-9a-f-]{36}\/Patient\.ndjson$/);

    const file = await call('GET', patientOut.url, who);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toContain('application/fhir+ndjson');
    const rows = ndjson(file.body);
    expect(rows).toHaveLength(patientCount);
    expect(rows.every((r) => r.resourceType === 'Patient')).toBe(true);
    const withNationalId = rows.filter((r) =>
      (r.identifier as { system: string }[]).some((i) => i.system === FHIR_SYSTEMS.moi),
    );
    expect(withNationalId.length).toBeGreaterThan(0);

    const jobId = location.split('/').pop()!;
    const audits = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findMany({ where: { resourceId: jobId }, orderBy: { createdAt: 'asc' } }),
    );
    expect(audits.map((a) => a.action)).toEqual([
      'fhir.bulk_export.request',
      'fhir.bulk_export.download',
    ]);
    expect(audits[1]!.metadata).toMatchObject({ type: 'Patient', count: patientCount });

    // 後台清單
    const list = (await admin('GET', '/integration/bulk-exports')).body as BulkExportJobItem[];
    expect(list[0]).toMatchObject({ id: jobId, status: 'COMPLETED' });
    expect(list[0]!.files.find((f) => f.type === 'Patient')!.url).toBe(
      `/api/v1/fhir/bulk-files/${jobId}/Patient.ndjson`,
    );
  });

  it('API 金鑰：可指定 _type；不含完整身分證字號；別人（其他申請者、其他診所）查不到', async () => {
    const who = { key: key.key };
    const res = await call('GET', `${BASE}/Patient/$export?_type=Patient,Observation`, who, {
      prefer: 'respond-async',
    });
    expect(res.statusCode).toBe(202);
    const location = res.headers['content-location'] as string;
    const manifest = await waitManifest(location, who);
    expect(manifest.output.map((o) => o.type).sort()).toEqual(['Observation', 'Patient']);

    const file = await call('GET', manifest.output.find((o) => o.type === 'Patient')!.url, who);
    const rows = ndjson(file.body);
    expect(
      rows.some((r) =>
        (r.identifier as { system: string }[]).some((i) => i.system === FHIR_SYSTEMS.moi),
      ),
    ).toBe(false);

    // 同診所的管理者（不同申請者）與其他診所都看不到
    expect((await call('GET', location, { cookie: adminCookie })).statusCode).toBe(404);
    expect((await call('GET', location, { cookie: qingheCookie })).statusCode).toBe(404);
    expect((await call('GET', manifest.output[0]!.url, { cookie: adminCookie })).statusCode).toBe(
      404,
    );
  });

  it('_since：只輸出之後有更新的資源（沒有更新時間的資源照常輸出）', async () => {
    const who = { key: key.key };
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const res = await kickoff(
      who,
      `?_since=${encodeURIComponent(future)}&_type=Patient,Organization`,
    );
    const manifest = await waitManifest(res.headers['content-location'] as string, who);
    expect(manifest.output.map((o) => o.type)).toEqual(['Organization']);
  });

  it('同一位申請者同時只能有一筆進行中；取消後查不到', async () => {
    const staff = await db.staff.findUniqueOrThrow({ where: { email: ACCOUNTS.admin } });
    const pending = await withTenant(db, yangbenId, (tx) =>
      tx.bulkExportJob.create({
        data: {
          requestedById: staff.id,
          role: 'ADMIN',
          permissions: [],
          types: [],
          requestUrl: 'test',
          status: 'RUNNING',
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      }),
    );
    const who = { cookie: adminCookie };
    const busy = await kickoff(who);
    expect(busy.statusCode).toBe(429);

    const location = `${BASE}/bulk-status/${pending.id}`;
    const progress = await call('GET', location, who);
    expect(progress.statusCode).toBe(202);
    expect(decodeURIComponent(progress.headers['x-progress'] as string)).toBe('產生中');

    expect((await call('DELETE', location, who)).statusCode).toBe(202);
    expect((await call('GET', location, who)).statusCode).toBe(404);
    expect((await kickoff(who)).statusCode).toBe(202);
  });

  it('過期的匯出自動刪除', async () => {
    const who = { cookie: adminCookie };
    const list = (await admin('GET', '/integration/bulk-exports')).body as BulkExportJobItem[];
    await withTenant(db, yangbenId, (tx) =>
      tx.bulkExportJob.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } }),
    );
    expect((await call('GET', `${BASE}/bulk-status/${list[0]!.id}`, who)).statusCode).toBe(404);
    expect((await admin('GET', '/integration/bulk-exports')).body).toEqual([]);
    const remaining = await withTenant(db, yangbenId, (tx) => tx.bulkExportFile.count());
    expect(remaining).toBe(0);
  });
});
