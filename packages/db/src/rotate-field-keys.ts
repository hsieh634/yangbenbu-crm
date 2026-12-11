import type { PrismaClient } from '@prisma/client';
import { currentFieldKeyId, decryptField, encryptField, hashField } from './field-crypto';
import { withTenant } from './tenant';

/**
 * 欄位加密金鑰輪替：把所有密文改用目前的 FIELD_ENCRYPTION_KEY 重新加密，
 * 並以目前的 FIELD_HASH_KEY 重新計算身分證字號雜湊。
 *
 * - 可以重複執行：已經是目前金鑰的密文會略過。
 * - 不需停機：更新時比對原本的密文（`WHERE col = 舊值`），
 *   若同時有人修改了這筆資料，就不覆蓋，留到下次執行再處理。
 * - 租戶資料表逐家診所處理，全程受 RLS 限制；每批一個短交易，不會長時間鎖表。
 */

interface Target {
  table: string;
  column: string;
  /** 有 RLS 的資料表需在診所範圍內處理 */
  tenant: boolean;
}

/** 所有加密欄位。新增加密欄位時請加到這裡（測試會比對 schema，漏加會失敗）。 */
export const ENCRYPTED_COLUMNS: readonly Target[] = [
  { table: 'clinic', column: 'line_channel_secret_enc', tenant: false },
  { table: 'clinic', column: 'line_access_token_enc', tenant: false },
  { table: 'clinic', column: 'alert_webhook_url_enc', tenant: false },
  { table: 'staff', column: 'totp_secret_enc', tenant: false },
  { table: 'patient', column: 'national_id_enc', tenant: true },
  { table: 'patient', column: 'allergies_enc', tenant: true },
  { table: 'patient', column: 'medical_history_enc', tenant: true },
  { table: 'visit', column: 'clinical_note_enc', tenant: true },
  { table: 'questionnaire_response', column: 'answers_enc', tenant: true },
  { table: 'questionnaire_invite', column: 'draft_enc', tenant: true },
  { table: 'care_plan', column: 'content_enc', tenant: true },
  { table: 'care_contact', column: 'note_enc', tenant: true },
  { table: 'outbound_message', column: 'body_enc', tenant: true },
  { table: 'bulk_export_file', column: 'content_enc', tenant: true },
];

export interface RotationResult {
  keyId: string;
  dryRun: boolean;
  /** `table.column` → 筆數 */
  columns: Record<string, { checked: number; reencrypted: number; skipped: number }>;
  rehashedNationalIds: number;
  /** 無法解密的資料（缺少舊金鑰或資料損毀），列出位置供人工處理，不中斷整體作業 */
  failures: { table: string; column: string; id: string; error: string }[];
}

type Db = Pick<PrismaClient, '$queryRawUnsafe' | '$executeRawUnsafe'>;

export async function rotateFieldKeys(
  prisma: PrismaClient,
  opts: { dryRun?: boolean; batchSize?: number; log?: (msg: string) => void } = {},
): Promise<RotationResult> {
  const dryRun = opts.dryRun ?? false;
  const batchSize = opts.batchSize ?? 200;
  const log = opts.log ?? (() => {});
  const keyId = currentFieldKeyId();
  const prefix = `v2:${keyId}:`;
  const result: RotationResult = {
    keyId,
    dryRun,
    columns: {},
    rehashedNationalIds: 0,
    failures: [],
  };

  // 每批一個交易；租戶資料表在交易內設定診所，受 RLS 限制
  const inScope = <T>(clinicId: string | null, fn: (db: Db) => Promise<T>): Promise<T> =>
    clinicId ? withTenant(prisma, clinicId, fn) : prisma.$transaction(fn);

  async function processColumn(t: Target, clinicId: string | null) {
    const key = `${t.table}.${t.column}`;
    const stat = (result.columns[key] ??= { checked: 0, reencrypted: 0, skipped: 0 });
    const rehash = t.table === 'patient' && t.column === 'national_id_enc';
    let lastId = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await inScope(clinicId, (db) =>
        db.$queryRawUnsafe<{ id: string; value: string; hash: string | null }[]>(
          `SELECT id::text AS id, "${t.column}" AS value, ${
            rehash ? 'national_id_hash' : 'NULL::text'
          } AS hash
             FROM "${t.table}"
            WHERE "${t.column}" IS NOT NULL AND id > $1::uuid
            ORDER BY id
            LIMIT $2`,
          lastId,
          batchSize,
        ),
      );
      if (rows.length === 0) break;
      lastId = rows[rows.length - 1]!.id;
      stat.checked += rows.length;

      const updates: { id: string; old: string; next: string; hash?: string }[] = [];
      for (const r of rows) {
        const stale = !r.value.startsWith(prefix);
        let plaintext: string | null = null;
        if (stale || rehash) {
          try {
            plaintext = decryptField(r.value);
          } catch (e) {
            result.failures.push({
              table: t.table,
              column: t.column,
              id: r.id,
              error: e instanceof Error ? e.message : String(e),
            });
            continue;
          }
        }
        const next = stale ? encryptField(plaintext!) : r.value;
        const hash = rehash ? hashField(plaintext!) : undefined;
        const hashChanged = rehash && hash !== r.hash;
        if (stale || hashChanged) {
          updates.push({ id: r.id, old: r.value, next, hash: hashChanged ? hash : undefined });
        }
      }
      if (updates.length === 0 || dryRun) {
        stat.reencrypted += dryRun ? updates.filter((u) => u.next !== u.old).length : 0;
        if (dryRun) result.rehashedNationalIds += updates.filter((u) => u.hash).length;
        continue;
      }
      await inScope(clinicId, async (db) => {
        // 問卷作答、關懷紀錄只能新增；此設定讓資料庫放行「只改加密欄位」的更新（只在本交易有效）
        await db.$executeRawUnsafe(`SELECT set_config('app.field_key_rotation', 'on', true)`);
        for (const u of updates) {
          const n = u.hash
            ? await db.$executeRawUnsafe(
                `UPDATE "${t.table}" SET "${t.column}" = $1, national_id_hash = $2
                  WHERE id = $3::uuid AND "${t.column}" = $4`,
                u.next,
                u.hash,
                u.id,
                u.old,
              )
            : await db.$executeRawUnsafe(
                `UPDATE "${t.table}" SET "${t.column}" = $1 WHERE id = $2::uuid AND "${t.column}" = $3`,
                u.next,
                u.id,
                u.old,
              );
          if (n === 0) {
            stat.skipped += 1; // 期間內被修改，下次再處理
          } else {
            if (u.next !== u.old) stat.reencrypted += 1;
            if (u.hash) result.rehashedNationalIds += 1;
          }
        }
      });
    }
  }

  for (const t of ENCRYPTED_COLUMNS.filter((c) => !c.tenant)) {
    await processColumn(t, null);
  }
  const clinics = await prisma.clinic.findMany({ select: { id: true, name: true } });
  for (const c of clinics) {
    log(`處理診所：${c.name}`);
    for (const t of ENCRYPTED_COLUMNS.filter((x) => x.tenant)) {
      await processColumn(t, c.id);
    }
  }
  return result;
}
