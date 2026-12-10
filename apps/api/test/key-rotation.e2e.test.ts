import { createCipheriv, randomBytes } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  ENCRYPTED_COLUMNS,
  currentFieldKeyId,
  fieldKeyId,
  rotateFieldKeys,
  withTenant,
} from '@yangbenbu/db';
import { CONSTITUTION_QUESTIONNAIRE, type Answers } from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

const ORIGINAL = {
  enc: process.env.FIELD_ENCRYPTION_KEY!,
  previous: process.env.FIELD_ENCRYPTION_KEYS_PREVIOUS,
  hash: process.env.FIELD_HASH_KEY!,
};
const NEW_ENC = randomBytes(32).toString('base64');
const NEW_HASH = randomBytes(32).toString('base64');

let app: NestFastifyApplication;
let frontDesk: Caller;
let doctor: Caller;
let health: Caller;
let responseId: string;
let yangbenId: string;
let patientId: string;
let nationalId: string;

function setKeys(enc: string, previous: string | undefined, hash: string) {
  process.env.FIELD_ENCRYPTION_KEY = enc;
  if (previous === undefined) delete process.env.FIELD_ENCRYPTION_KEYS_PREVIOUS;
  else process.env.FIELD_ENCRYPTION_KEYS_PREVIOUS = previous;
  process.env.FIELD_HASH_KEY = hash;
}

/** 早期版本的格式（沒有金鑰編號），用來確認舊資料仍可讀取並會被升級 */
function legacyEncrypt(plaintext: string, base64Key: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(base64Key, 'base64'), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
}

/** 所有加密欄位中，不是用指定金鑰加密的筆數 */
async function staleCount(keyId: string): Promise<number> {
  let total = 0;
  const clinics = await db.clinic.findMany({ select: { id: true } });
  for (const t of ENCRYPTED_COLUMNS) {
    const sql = `SELECT count(*)::int AS n FROM "${t.table}"
                  WHERE "${t.column}" IS NOT NULL AND "${t.column}" NOT LIKE 'v2:${keyId}:%'`;
    const scopes = t.tenant ? clinics.map((c) => c.id) : [null];
    for (const clinicId of scopes) {
      const rows = clinicId
        ? await withTenant(db, clinicId, (tx) => tx.$queryRawUnsafe<{ n: number }[]>(sql))
        : await db.$queryRawUnsafe<{ n: number }[]>(sql);
      total += rows[0]!.n;
    }
  }
  return total;
}

beforeAll(async () => {
  app = await startApp();
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  doctor = as(app, await login(app, ACCOUNTS.doctor));
  health = as(app, await login(app, ACCOUNTS.health));
  yangbenId = await clinicIdBySlug('demo-yangben');
  const p = await withTenant(db, yangbenId, (tx) =>
    tx.patient.findFirstOrThrow({
      where: { chartNo: 'P00003', nationalIdEnc: { not: null } },
    }),
  );
  patientId = p.id;
  nationalId = (await frontDesk('POST', `/patients/${patientId}/national-id/reveal`)).body
    .nationalId;
  // 只能新增的資料表也要能輪替：準備一筆問卷作答與一筆關懷紀錄
  const templates = (await frontDesk('GET', '/questionnaire-templates')).body as {
    id: string;
    code: string;
  }[];
  const answers: Answers = {};
  for (const q of CONSTITUTION_QUESTIONNAIRE.questions) answers[q.id] = 3;
  const qr = await frontDesk('POST', `/patients/${patientId}/questionnaire-responses`, {
    templateId: templates.find((t) => t.code === 'TCM_CONSTITUTION')!.id,
    answers,
  });
  expect(qr.status).toBe(201);
  responseId = qr.body.id;
  const task = await health('POST', '/follow-ups', {
    patientId,
    title: '金鑰輪替測試關懷',
    dueDate: new Date().toISOString().slice(0, 10),
  });
  expect(task.status).toBe(201);
  expect(
    (
      await health('POST', `/follow-ups/${task.body.id}/contacts`, {
        channel: 'PHONE',
        outcome: 'REACHED',
        note: '睡眠改善',
      })
    ).status,
  ).toBe(201);
  // 一筆早期格式的資料
  await withTenant(db, yangbenId, (tx) =>
    tx.patient.update({
      where: { id: patientId },
      data: { allergiesEnc: legacyEncrypt('盤尼西林', ORIGINAL.enc), hasAllergy: true },
    }),
  );
});

afterAll(async () => {
  // 換回原本的金鑰，讓之後的測試檔使用同一份資料庫
  setKeys(ORIGINAL.enc, NEW_ENC, ORIGINAL.hash);
  const back = await rotateFieldKeys(db);
  setKeys(ORIGINAL.enc, ORIGINAL.previous, ORIGINAL.hash);
  expect(back.failures).toEqual([]);
  await app.close();
});

describe('欄位加密金鑰輪替', () => {
  it('輪替清單涵蓋資料庫中所有加密欄位', async () => {
    const rows = await db.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name LIKE '%\\_enc'`;
    const inDb = rows.map((r) => `${r.table_name}.${r.column_name}`).sort();
    expect(ENCRYPTED_COLUMNS.map((c) => `${c.table}.${c.column}`).sort()).toEqual(inDb);
  });

  it('早期格式（v1）的資料仍可讀取', async () => {
    const res = await frontDesk('GET', `/patients/${patientId}`);
    expect(res.status).toBe(200);
    expect(res.body.allergies).toBe('盤尼西林');
  });

  it('換新金鑰後，舊金鑰加密的資料仍可讀取，新資料用新金鑰加密', async () => {
    setKeys(NEW_ENC, ORIGINAL.enc, NEW_HASH);
    expect(currentFieldKeyId()).toBe(fieldKeyId(Buffer.from(NEW_ENC, 'base64')));

    const res = await frontDesk('GET', `/patients/${patientId}`);
    expect(res.body.allergies).toBe('盤尼西林');
    const reveal = await frontDesk('POST', `/patients/${patientId}/national-id/reveal`);
    expect(reveal.body.nationalId).toBe(nationalId);

    expect(
      (await doctor('PATCH', `/patients/${patientId}`, { medicalHistory: '高血壓（輪替測試）' }))
        .status,
    ).toBe(200);
    const row = await withTenant(db, yangbenId, (tx) =>
      tx.patient.findUniqueOrThrow({ where: { id: patientId } }),
    );
    expect(row.medicalHistoryEnc).toMatch(new RegExp(`^v2:${currentFieldKeyId()}:`));
  });

  it('試跑只統計，不寫入資料', async () => {
    const before = await staleCount(currentFieldKeyId());
    expect(before).toBeGreaterThan(0);
    const r = await rotateFieldKeys(db, { dryRun: true });
    expect(r.failures).toEqual([]);
    const counted = Object.values(r.columns).reduce((n, c) => n + c.reencrypted, 0);
    expect(counted).toBe(before);
    expect(r.rehashedNationalIds).toBeGreaterThan(0);
    expect(await staleCount(currentFieldKeyId())).toBe(before);
  });

  it('執行後所有密文都改用新金鑰，身分證字號雜湊也重新計算', async () => {
    const r = await rotateFieldKeys(db);
    expect(r.failures).toEqual([]);
    expect(Object.values(r.columns).every((c) => c.skipped === 0)).toBe(true);
    expect(await staleCount(currentFieldKeyId())).toBe(0);

    // 雜湊改用新的 FIELD_HASH_KEY 後，仍能以完整身分證字號搜尋
    const search = await frontDesk('GET', `/patients?q=${nationalId}`);
    expect(search.body.items.map((p: { id: string }) => p.id)).toEqual([patientId]);

    // 可重複執行：第二次沒有需要處理的資料
    const again = await rotateFieldKeys(db);
    expect(Object.values(again.columns).every((c) => c.reencrypted === 0)).toBe(true);
    expect(again.rehashedNationalIds).toBe(0);
  });

  it('只能新增的資料表：輪替以外的修改與刪除仍一律拒絕', async () => {
    const attempt = (sql: string, rotation: boolean) =>
      withTenant(db, yangbenId, async (tx) => {
        if (rotation) await tx.$executeRaw`SELECT set_config('app.field_key_rotation', 'on', true)`;
        return tx.$executeRawUnsafe(sql, responseId);
      });
    // 沒有開啟輪替：連加密欄位也不能改
    await expect(
      attempt(
        `UPDATE questionnaire_response SET answers_enc = answers_enc || '' WHERE id = $1::uuid`,
        false,
      ),
    ).rejects.toThrow(/append-only/);
    // 開啟輪替但改到其他欄位
    await expect(
      attempt(`UPDATE questionnaire_response SET summary = '竄改' WHERE id = $1::uuid`, true),
    ).rejects.toThrow(/append-only/);
    // 開啟輪替也不能刪除
    await expect(
      attempt(`DELETE FROM questionnaire_response WHERE id = $1::uuid`, true),
    ).rejects.toThrow(/append-only/);
    // 問卷作答在輪替後仍可讀取
    expect((await doctor('GET', `/fhir/QuestionnaireResponse/${responseId}`)).status).toBe(200);
  });

  it('移除舊金鑰後服務照常運作', async () => {
    setKeys(NEW_ENC, undefined, NEW_HASH);
    const res = await frontDesk('GET', `/patients/${patientId}`);
    expect(res.body.allergies).toBe('盤尼西林');
    expect(res.body.medicalHistory).toBe('高血壓（輪替測試）');
    const reveal = await frontDesk('POST', `/patients/${patientId}/national-id/reveal`);
    expect(reveal.body.nationalId).toBe(nationalId);
  });

  it('缺少舊金鑰時列出無法解密的資料，不中斷其他資料', async () => {
    const third = randomBytes(32).toString('base64');
    setKeys(third, undefined, NEW_HASH);
    const r = await rotateFieldKeys(db, { dryRun: true });
    expect(r.failures.length).toBeGreaterThan(0);
    expect(r.failures[0]!.error).toContain('找不到編號');
    // 補回金鑰，供 afterAll 換回原本的金鑰
    setKeys(NEW_ENC, undefined, NEW_HASH);
  });
});
