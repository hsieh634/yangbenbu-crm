import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { withTenant } from '@yangbenbu/db';
import { type ApiKeyCreated, type ApiKeyInfo, addDays, localDate } from '@yangbenbu/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

// 診所端同步程式（單一檔案，放在網站的下載區）
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SyncModule = any;
let sync: SyncModule;

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let importKey: ApiKeyCreated;
let readKey: ApiKeyCreated;
let folder: string;

const today = localDate(new Date(), 'Asia/Taipei');
const API = 'http://localhost/api/v1';

/** 把同步程式的 fetch 接到測試用的 API（不必真的開 port） */
function injectFetch(override?: (path: string) => number | undefined) {
  return async (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ) => {
    const path = url.slice('http://localhost'.length);
    const forced = override?.(path);
    if (forced) return new Response(JSON.stringify({ title: 'busy' }), { status: forced });
    const res = await app.inject({
      method: init.method as 'GET' | 'POST',
      url: path,
      headers: init.headers,
      payload: init.body,
    });
    return new Response(res.body, { status: res.statusCode });
  };
}

function config(key: string, extra: Record<string, unknown> = {}) {
  return sync.parseConfig({ apiUrl: API, apiKey: key, folder, settleSeconds: 0, ...extra });
}

beforeAll(async () => {
  // 以網址載入：同步程式是給診所電腦直接執行的 .mjs，沒有型別宣告
  sync = await import(
    pathToFileURL(resolve(__dirname, '../../web/public/downloads/his-sync.mjs')).href
  );
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  admin = as(app, await login(app, ACCOUNTS.admin));
  importKey = (
    await admin('POST', '/integration/api-keys', { name: '櫃台電腦同步', scopes: ['import:write'] })
  ).body;
  readKey = (await admin('POST', '/integration/api-keys', { name: '資料平台' })).body;
});

afterAll(async () => {
  for (const k of [importKey, readKey]) await admin('DELETE', `/integration/api-keys/${k.id}`);
  await withTenant(db, yangbenId, async (tx) => {
    const ids = (
      await tx.patient.findMany({ where: { chartNo: { startsWith: 'S7' } }, select: { id: true } })
    ).map((p) => p.id);
    await tx.appointment.deleteMany({ where: { patientId: { in: ids } } });
    for (const id of ids)
      await tx.patient.update({
        where: { id },
        data: {
          deletedAt: new Date(),
          chartNo: `DEL-${id.slice(-12)}`,
          nationalIdEnc: null,
          nationalIdHash: null,
          nationalIdLast4: null,
        },
      });
  });
  await app.close();
});

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'his-sync-'));
  return () => rm(folder, { recursive: true, force: true });
});

describe('API 金鑰權限範圍', () => {
  it('建立時勾選範圍；匯入金鑰不能讀 FHIR、唯讀金鑰不能匯入', async () => {
    expect(importKey.scopes).toEqual(['import:write']);
    expect(readKey.scopes).toEqual(['fhir:read']);
    const list = (await admin('GET', '/integration/api-keys')).body as ApiKeyCreated[];
    expect(list.find((k) => k.id === importKey.id)!.scopes).toEqual(['import:write']);

    const bearer = (k: string) => ({ authorization: `Bearer ${k}` });
    const fhir = await app.inject({
      method: 'GET',
      url: '/api/v1/fhir/Patient',
      headers: bearer(importKey.key),
    });
    expect(fhir.statusCode).toBe(403);
    const imp = await app.inject({
      method: 'POST',
      url: '/api/v1/imports/patients/preview',
      headers: bearer(readKey.key),
      payload: { csv: '姓名,生日,手機\n' },
    });
    expect(imp.statusCode).toBe(403);
    // 其他後台 API 一律不接受金鑰
    const staff = await app.inject({
      method: 'GET',
      url: '/api/v1/patients',
      headers: bearer(importKey.key),
    });
    expect(staff.statusCode).toBe(401);

    const info = await app.inject({
      method: 'GET',
      url: '/api/v1/integration/key-info',
      headers: bearer(importKey.key),
    });
    expect(info.json() as ApiKeyInfo).toEqual({
      clinic: '養本堂中醫診所（示範）',
      name: '櫃台電腦同步',
      scopes: ['import:write'],
    });
  });

  it('沒有選任何範圍時拒絕建立', async () => {
    const res = await admin('POST', '/integration/api-keys', { name: 'x', scopes: [] });
    expect(res.status).toBe(400);
  });
});

describe('HIS 資料夾同步程式', () => {
  it('設定檔檢查', () => {
    expect(() =>
      sync.parseConfig({ apiUrl: 'http://example.com/api/v1', apiKey: importKey.key, folder: '.' }),
    ).toThrow(/https/);
    expect(() =>
      sync.parseConfig({ apiUrl: 'https://crm.example/api/v1', apiKey: 'abc', folder: '.' }),
    ).toThrow(/apiKey/);
    const c = sync.parseConfig(
      { apiUrl: 'https://crm.example/api/v1/', apiKey: importKey.key, folder: 'his' },
      '/data',
    );
    expect(c).toMatchObject({
      apiUrl: 'https://crm.example/api/v1',
      folder: '/data/his',
      intervalMinutes: 5,
    });
  });

  it('依檔名判斷種類；Big5 自動轉碼', () => {
    expect(sync.kindOf('patients_20261211.csv').kind).toBe('patients');
    expect(sync.kindOf('預約_1211.CSV').kind).toBe('appointments');
    expect(sync.kindOf('領藥.csv').kind).toBe('medications');
    expect(sync.kindOf('patients.xlsx')).toBeNull();
    expect(sync.kindOf('readme.csv')).toBeNull();
    const big5 = Buffer.from([175, 102, 190, 250, 184, 185, 44, 169, 109, 166, 87]);
    expect(sync.decodeCsv(big5)).toBe('病歷號,姓名');
  });

  it('連線檢查：唯讀金鑰沒有匯入權限', async () => {
    await expect(sync.checkConnection(config(importKey.key), injectFetch())).resolves.toMatchObject(
      {
        scopes: ['import:write'],
      },
    );
    await expect(sync.checkConnection(config(readKey.key), injectFetch())).rejects.toThrow(
      /沒有「HIS 資料匯入」權限/,
    );
  });

  it('上傳病患再上傳預約；有問題的檔案移到「匯入失敗」；其他檔案不動', async () => {
    const d2 = addDays(today, 2);
    await writeFile(
      join(folder, 'appointments_1211.csv'),
      ['病歷號,看診日期,時間,醫師', `S70001,${d2},20:30,陳柏翰`, `S79999,${d2},20:40,陳柏翰`].join(
        '\r\n',
      ),
    );
    await writeFile(
      join(folder, 'patients_1211.csv'),
      [
        '病歷號,姓名,性別,出生日期,手機',
        'S70001,同步甲,女,1980-02-03,0912700001',
        'S70002,同步乙,男,1975-06-07,0912700002',
      ].join('\r\n'),
    );
    await writeFile(join(folder, '領藥_壞.csv'), '日期,藥名\n2026-01-01,四物湯');
    await writeFile(join(folder, 'notes.txt'), 'not csv');

    const lines: string[] = [];
    const outcomes = await sync.syncOnce(config(importKey.key), {
      fetchImpl: injectFetch(),
      log: (m: string) => lines.push(m),
    });
    expect(outcomes.map((o: { file: string; status: string }) => [o.file, o.status])).toEqual([
      ['patients_1211.csv', 'imported'],
      ['appointments_1211.csv', 'imported'],
      ['領藥_壞.csv', 'failed'],
    ]);
    expect(outcomes[0].result).toMatchObject({ created: 2 });
    expect(outcomes[1].result).toMatchObject({ created: 1, failed: 1 });
    expect(outcomes[1].problems).toEqual([
      { line: 3, chartNo: 'S79999', messages: [expect.stringContaining('找不到病歷號')] },
    ]);
    expect(lines[0]).toContain('新增 2');

    // 檔案搬移與結果檔
    expect((await readdir(folder)).sort()).toEqual(['notes.txt', '匯入失敗', '已匯入'].sort());
    const done = await readdir(join(folder, '已匯入'));
    expect(done.filter((f) => f.endsWith('.result.json'))).toHaveLength(2);
    const failed = await readdir(join(folder, '匯入失敗'));
    const errorFile = failed.find((f) => f.endsWith('.error.txt'))!;
    expect(await readFile(join(folder, '匯入失敗', errorFile), 'utf8')).toContain('缺少必要欄位');
    // 結果檔不含姓名
    const resultText = await readFile(
      join(
        folder,
        '已匯入',
        done.find((f) => f.includes('appointments') && f.endsWith('.json'))!,
      ),
      'utf8',
    );
    expect(resultText).not.toContain('同步甲');

    // 資料寫入，稽核紀錄標示是哪一把金鑰
    const patients = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findMany({ where: { chartNo: { in: ['S70001', 'S70002'] } } }),
    );
    expect(patients).toHaveLength(2);
    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'appointment.import' },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(audit?.metadata).toMatchObject({ apiKey: { name: '櫃台電腦同步' } });

    // 再跑一次：沒有新檔案，什麼都不做
    expect(await sync.syncOnce(config(importKey.key), { fetchImpl: injectFetch() })).toEqual([]);
  });

  it('檔案還在寫入（剛修改）先不上傳', async () => {
    const path = join(folder, 'patients_new.csv');
    await writeFile(path, '病歷號,姓名,性別,出生日期,手機\nS70003,同步丙,女,1990-01-01,0912700003');
    const outcomes = await sync.syncOnce(config(importKey.key, { settleSeconds: 60 }), {
      fetchImpl: injectFetch(),
    });
    expect(outcomes).toEqual([]);
    const old = new Date(Date.now() - 120_000);
    await utimes(path, old, old);
    const again = await sync.syncOnce(config(importKey.key, { settleSeconds: 60 }), {
      fetchImpl: injectFetch(),
    });
    expect(again[0]).toMatchObject({ file: 'patients_new.csv', status: 'imported' });
  });

  it('伺服器忙碌：檔案留在原處，下一輪再傳；金鑰撤銷：停止並回報', async () => {
    const path = join(folder, 'patients_retry.csv');
    await writeFile(path, '病歷號,姓名,性別,出生日期,手機\nS70004,同步丁,男,1988-08-08,0912700004');
    const busy = await sync.syncOnce(config(importKey.key), {
      fetchImpl: injectFetch((p) => (p.startsWith('/api/v1/imports') ? 503 : undefined)),
    });
    expect(busy).toMatchObject([{ file: 'patients_retry.csv', status: 'retry' }]);
    expect(await readdir(folder)).toContain('patients_retry.csv');

    const revoked = (
      await admin('POST', '/integration/api-keys', { name: '暫時', scopes: ['import:write'] })
    ).body as ApiKeyCreated;
    await admin('DELETE', `/integration/api-keys/${revoked.id}`);
    await expect(
      sync.syncOnce(config(revoked.key), { fetchImpl: injectFetch() }),
    ).rejects.toBeInstanceOf(sync.FatalError);
    expect(await readdir(folder)).toContain('patients_retry.csv');
  });
});
