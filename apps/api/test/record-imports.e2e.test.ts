import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { cleanupDemoVisitorData, withTenant } from '@yangbenbu/db';
import { type RecordImportPreview, addDays, localDate, parseCsv } from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let frontDesk: Caller;
let qingheAdmin: Caller;

const today = localDate(new Date(), 'Asia/Taipei');
/** 西元 → 民國（例如 2026-12-15 → 115/12/15） */
const roc = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return `${Number(y) - 1911}/${m}/${d}`;
};
const csv = (rows: string[][]) => rows.map((r) => r.join(',')).join('\r\n');

beforeAll(async () => {
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  admin = as(app, await login(app, ACCOUNTS.admin));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  qingheAdmin = as(app, await login(app, ACCOUNTS.adminQinghe));
});

afterAll(async () => {
  // 不影響其他測試的可預約時段與領藥紀錄
  await withTenant(db, yangbenId, async (tx) => {
    await tx.appointment.deleteMany({ where: { source: 'HIS_IMPORT' } });
    await tx.medicationDispense.deleteMany({ where: { isImported: true } });
  });
  await app.close();
});

describe('HIS 預約匯入', () => {
  const d2 = addDays(today, 2);
  const d3 = addDays(today, 3);
  const file = csv([
    ['病歷號', '看診日期', '時間', '醫師', '診療項目', '備註'],
    ['P00001', roc(d2), '下午8:10', '陳柏翰醫師', '針灸', 'HIS 帶入'],
    ['p00002', `${d3.replaceAll('-', '/')} 20:20`, '', '許心怡', '', ''],
    ['P99999', roc(d2), '11:00', '陳柏翰', '', ''],
    ['P00003', roc(d2), '11:00', '王大明', '', ''],
    ['P00004', roc(addDays(today, -1)), '09:00', '陳柏翰', '', ''],
    ['P00001', d2, '20:10', '陳柏翰', '針灸', ''],
    ['P00005', roc(d2), '25:00', '陳柏翰', '', ''],
    ['P00006', roc(d2), '2040', '陳柏翰', '不存在的項目', ''],
  ]);

  it('只有管理者能匯入；未知類型回 404', async () => {
    expect((await frontDesk('POST', '/imports/appointments/preview', { csv: file })).status).toBe(
      403,
    );
    expect((await admin('POST', '/imports/visits/preview', { csv: file })).status).toBe(404);
  });

  it('預覽：逐列標示新增、略過、錯誤與原因', async () => {
    const res = await admin('POST', '/imports/appointments/preview', { csv: file });
    expect(res.status).toBe(200);
    const p = res.body as RecordImportPreview;
    expect(p.missingColumns).toEqual([]);
    expect(p.totals).toEqual({ create: 3, skip: 1, error: 4 });
    const byLine = new Map(p.rows.map((r) => [r.line, r]));
    expect(byLine.get(2)).toMatchObject({
      action: 'create',
      chartNo: 'P00001',
      patientName: expect.any(String),
      summary: `${d2.slice(5).replace('-', '/')} 20:10 陳柏翰・針灸`,
    });
    expect(byLine.get(3)).toMatchObject({ action: 'create', chartNo: 'P00002' });
    expect(byLine.get(4)!.messages[0]).toContain('找不到病歷號 P99999');
    expect(byLine.get(5)!.messages[0]).toContain('找不到醫師「王大明」');
    expect(byLine.get(6)!.messages).toContain('預約時間已過，只匯入尚未到來的預約');
    expect(byLine.get(7)).toMatchObject({ action: 'skip', messages: ['與第 2 列重複'] });
    expect(byLine.get(8)!.messages).toContain('時間「25:00」無法辨識');
    // 對不到服務項目只是提醒，仍然匯入
    expect(byLine.get(9)).toMatchObject({
      action: 'create',
      messages: ['找不到服務項目「不存在的項目」，將以未指定匯入'],
    });
  });

  it('匯入後出現在預約中（來源標示 HIS 匯入）；重複匯入不會重複建立', async () => {
    const startedAt = new Date();
    const res = await admin('POST', '/imports/appointments', { csv: file });
    expect(res.body).toEqual({ created: 3, skipped: 1, failed: 4 });
    const rows = await withTenant(db, yangbenId, (tx) =>
      tx.appointment.findMany({
        where: { source: 'HIS_IMPORT' },
        include: { patient: { select: { chartNo: true } }, doctor: { select: { name: true } } },
        orderBy: { startAt: 'asc' },
      }),
    );
    expect(rows.map((r) => [r.patient.chartNo, r.doctor.name])).toEqual(
      expect.arrayContaining([
        ['P00001', '陳柏翰'],
        ['P00006', '陳柏翰'],
        ['P00002', '許心怡'],
      ]),
    );
    const acu = rows.find((r) => r.patient.chartNo === 'P00001')!;
    // 針灸 30 分鐘；未指定服務且未填時長時預設 30 分鐘
    expect((acu.endAt.getTime() - acu.startAt.getTime()) / 60_000).toBe(30);
    expect(acu.note).toBe('HIS 帶入');

    const list = await frontDesk('GET', `/appointments?from=${d2}&to=${d2}`);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain('HIS_IMPORT');

    const again = await admin('POST', '/imports/appointments', { csv: file });
    expect(again.body).toEqual({ created: 0, skipped: 4, failed: 4 });

    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        // 其他測試檔（例如 HIS 資料夾同步）也會寫入匯入稽核，只看本測試之後的第一筆
        where: { action: 'appointment.import', createdAt: { gte: startedAt } },
        orderBy: { createdAt: 'asc' },
      }),
    );
    expect(audit?.metadata).toMatchObject({
      created: 3,
      chartNos: expect.arrayContaining(['P00001']),
    });
    expect(JSON.stringify(audit?.metadata)).not.toMatch(/[一-鿿]{2,}/); // 不含姓名
  });

  it('其他診所的病患對不到', async () => {
    const p = (await qingheAdmin('POST', '/imports/appointments/preview', { csv: file }))
      .body as RecordImportPreview;
    expect(p.totals.create).toBe(0);
  });

  it('缺少必要欄位時列出缺少哪些', async () => {
    const p = (
      await admin('POST', '/imports/appointments/preview', { csv: '姓名,日期\n王小明,115/12/1' })
    ).body as RecordImportPreview;
    expect(p.missingColumns.map((c) => c.label)).toEqual(['病歷號或身分證字號', '時間', '醫師']);
    expect(p.rows).toEqual([]);
    expect(
      (await admin('POST', '/imports/appointments', { csv: '姓名,日期\n王小明,115/12/1' })).status,
    ).toBe(400);
  });
});

describe('HIS 領藥紀錄匯入', () => {
  const past = addDays(today, -3);
  const file = csv([
    ['病歷號', '調劑日期', '給藥天數', '處方名稱', '處方箋號'],
    ['P00010', roc(past), '7', '科學中藥', 'RX-001'],
    ['P00010', roc(past), '7 天', '科學中藥', 'RX-001'],
    ['P00011', past.replaceAll('-', ''), '14', '', ''],
    ['P00012', roc(addDays(today, 1)), '7', '', ''],
    ['P00013', roc(past), '0', '', ''],
    ['P00014', roc(past), '', '', ''],
  ]);

  it('預覽與匯入：計算下次可領藥日，處方號重複的略過', async () => {
    const p = (await admin('POST', '/imports/medications/preview', { csv: file }))
      .body as RecordImportPreview;
    expect(p.totals).toEqual({ create: 2, skip: 1, error: 3 });
    const byLine = new Map(p.rows.map((r) => [r.line, r]));
    expect(byLine.get(4)!.summary).toBe(`${past.replaceAll('-', '/')} 中藥（HIS 匯入） 14 天`);
    expect(byLine.get(5)!.messages).toContain('領藥日期不能晚於今天');
    expect(byLine.get(6)!.messages[0]).toContain('天數「0」');
    expect(byLine.get(7)!.messages).toContain('缺少天數');

    expect((await admin('POST', '/imports/medications', { csv: file })).body).toEqual({
      created: 2,
      skipped: 1,
      failed: 3,
    });
    const rows = await withTenant(db, yangbenId, (tx) =>
      tx.medicationDispense.findMany({
        where: { isImported: true },
        include: { patient: { select: { chartNo: true } } },
      }),
    );
    const rx = rows.find((r) => r.hisRxNo === 'RX-001')!;
    expect(rx.patient.chartNo).toBe('P00010');
    expect(rx.nextEligibleOn.toISOString().slice(0, 10)).toBe(addDays(past, 7));
    expect(rx.createdById).not.toBeNull();

    // 病患頁的領藥紀錄看得到
    const patientId = rx.patientId;
    const list = await frontDesk('GET', `/patients/${patientId}/dispenses`);
    expect(JSON.stringify(list.body)).toContain('科學中藥');

    const again = await admin('POST', '/imports/medications', { csv: file });
    expect(again.body).toEqual({ created: 0, skipped: 3, failed: 3 });
  });

  it('解析器接受 BOM 與引號欄位', () => {
    expect(parseCsv('﻿"病歷號","天數"\r\n"P1","7"')).toEqual([
      ['病歷號', '天數'],
      ['P1', '7'],
    ]);
  });
});

it('示範站：試用者匯入的預約與領藥紀錄 24 小時後清除', async () => {
  const later = new Date(Date.now() + 25 * 3_600_000);
  const result = await cleanupDemoVisitorData(db, yangbenId, later);
  expect(result.removedAppointments).toBe(3);
  expect(result.voidedDispenses).toBe(2);
  const left = await withTenant(db, yangbenId, (tx) =>
    tx.appointment.count({ where: { source: 'HIS_IMPORT', status: { not: 'CANCELLED' } } }),
  );
  expect(left).toBe(0);
});
