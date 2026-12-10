import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

/**
 * 敏感欄位的應用層加密（身分證字號、病史、醫師紀錄、TOTP 金鑰等）。
 *
 * - 加密：AES-256-GCM，格式 `v2:<金鑰編號>:<base64(iv | authTag | ciphertext)>`。
 *   金鑰編號是金鑰 SHA-256 的前 8 個十六進位字元，只用來挑選金鑰，不洩漏金鑰本身。
 * - 金鑰輪替：`FIELD_ENCRYPTION_KEY` 是目前的金鑰，新資料一律用它加密；
 *   舊金鑰放在 `FIELD_ENCRYPTION_KEYS_PREVIOUS`（逗號分隔），仍可解密舊資料。
 *   換完金鑰後執行 `rotate-field-keys`，把所有密文改用新金鑰重新加密，之後即可移除舊金鑰。
 *   早期的 `v1:<base64>` 格式沒有金鑰編號，解密時依序嘗試每把金鑰（GCM 驗證失敗即換下一把）。
 * - 雜湊：HMAC-SHA256，用於精確比對查詢（例如以身分證字號找病患），與加密使用不同金鑰。
 */
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

interface FieldKey {
  id: string;
  key: Buffer;
}

function parseKey(raw: string, name: string): Buffer {
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) throw new Error(`${name} 必須是 32 bytes 的 base64 字串`);
  return key;
}

export function fieldKeyId(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 8);
}

let cache: { raw: string; current: FieldKey; all: FieldKey[] } | null = null;

/** 目前金鑰與所有可用於解密的金鑰（目前的排第一）。環境變數改變時重新讀取。 */
function encryptionKeys(): { current: FieldKey; all: FieldKey[] } {
  const currentRaw = process.env.FIELD_ENCRYPTION_KEY;
  if (!currentRaw) throw new Error('環境變數 FIELD_ENCRYPTION_KEY 未設定');
  const previousRaw = process.env.FIELD_ENCRYPTION_KEYS_PREVIOUS ?? '';
  const raw = `${currentRaw}|${previousRaw}`;
  if (cache?.raw === raw) return cache;

  const key = parseKey(currentRaw, 'FIELD_ENCRYPTION_KEY');
  const current = { id: fieldKeyId(key), key };
  const all = [current];
  for (const part of previousRaw.split(',')) {
    if (!part.trim()) continue;
    const k = parseKey(part, 'FIELD_ENCRYPTION_KEYS_PREVIOUS 中的每一把金鑰');
    const id = fieldKeyId(k);
    if (all.some((x) => x.id === id)) continue;
    all.push({ id, key: k });
  }
  cache = { raw, current, all };
  return cache;
}

function hashKey(): Buffer {
  const raw = process.env.FIELD_HASH_KEY;
  if (!raw) throw new Error('環境變數 FIELD_HASH_KEY 未設定');
  return parseKey(raw, 'FIELD_HASH_KEY');
}

function decryptWith(key: Buffer, payload: string): string {
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, IV_LENGTH);
  const tag = buf.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const ciphertext = buf.subarray(IV_LENGTH + TAG_LENGTH);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function encryptField(plaintext: string): string {
  const { current } = encryptionKeys();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', current.key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${current.id}:${Buffer.concat([iv, tag, ciphertext]).toString('base64')}`;
}

export function decryptField(encrypted: string): string {
  const { all } = encryptionKeys();
  if (encrypted.startsWith('v2:')) {
    const [, id, payload] = encrypted.split(':', 3);
    if (!id || !payload) throw new Error('不支援的加密格式');
    const k = all.find((x) => x.id === id);
    if (!k) {
      throw new Error(
        `找不到編號 ${id} 的加密金鑰，請確認 FIELD_ENCRYPTION_KEY 或 FIELD_ENCRYPTION_KEYS_PREVIOUS`,
      );
    }
    return decryptWith(k.key, payload);
  }
  if (encrypted.startsWith('v1:')) {
    const payload = encrypted.slice(3);
    for (const k of all) {
      try {
        return decryptWith(k.key, payload);
      } catch {
        // 不是這把金鑰，換下一把
      }
    }
    throw new Error('無法以任何已設定的金鑰解密');
  }
  throw new Error('不支援的加密格式');
}

/** 這筆密文是否不是用目前的金鑰加密（需要重新加密） */
export function needsReencryption(encrypted: string): boolean {
  const { current } = encryptionKeys();
  return !encrypted.startsWith(`v2:${current.id}:`);
}

/** 目前加密金鑰的編號，供輪替腳本與啟動紀錄顯示 */
export function currentFieldKeyId(): string {
  return encryptionKeys().current.id;
}

export function hashField(value: string): string {
  return createHmac('sha256', hashKey()).update(value).digest('base64url');
}

/** 檢查金鑰是否設定正確，服務啟動時呼叫，避免執行到一半才失敗。 */
export function assertFieldKeys(): void {
  encryptionKeys();
  hashKey();
}
