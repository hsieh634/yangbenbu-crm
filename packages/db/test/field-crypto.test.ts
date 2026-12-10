import { createCipheriv, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  currentFieldKeyId,
  decryptField,
  encryptField,
  hashField,
  needsReencryption,
} from '../src/field-crypto';

const KEY_A = randomBytes(32).toString('base64');
const KEY_B = randomBytes(32).toString('base64');

beforeEach(() => {
  process.env.FIELD_ENCRYPTION_KEY = KEY_A;
  delete process.env.FIELD_ENCRYPTION_KEYS_PREVIOUS;
  process.env.FIELD_HASH_KEY = randomBytes(32).toString('base64');
});

describe('欄位加密', () => {
  it('加密後可以解回原文', () => {
    const enc = encryptField('A123456789');
    expect(enc).toMatch(new RegExp(`^v2:${currentFieldKeyId()}:`));
    expect(enc).not.toContain('A123456789');
    expect(decryptField(enc)).toBe('A123456789');
  });

  it('相同明文每次加密結果不同（隨機 IV）', () => {
    expect(encryptField('A123456789')).not.toBe(encryptField('A123456789'));
  });

  it('密文被竄改時解密失敗', () => {
    const enc = encryptField('A123456789');
    const prefix = enc.slice(0, enc.lastIndexOf(':') + 1);
    const buf = Buffer.from(enc.slice(prefix.length), 'base64');
    buf[buf.length - 1]! ^= 0xff;
    expect(() => decryptField(`${prefix}${buf.toString('base64')}`)).toThrow();
  });

  it('雜湊值固定，可用於比對查詢', () => {
    expect(hashField('A123456789')).toBe(hashField('A123456789'));
    expect(hashField('A123456789')).not.toBe(hashField('B123456789'));
  });

  it('換金鑰後，舊金鑰放在 FIELD_ENCRYPTION_KEYS_PREVIOUS 仍可解密', () => {
    const old = encryptField('病史');
    process.env.FIELD_ENCRYPTION_KEY = KEY_B;
    expect(() => decryptField(old)).toThrow(/找不到編號/);
    process.env.FIELD_ENCRYPTION_KEYS_PREVIOUS = KEY_A;
    expect(decryptField(old)).toBe('病史');
    expect(needsReencryption(old)).toBe(true);
    const fresh = encryptField('病史');
    expect(needsReencryption(fresh)).toBe(false);
    expect(decryptField(fresh)).toBe('病史');
  });

  it('早期格式（v1，沒有金鑰編號）依序嘗試每把金鑰', () => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(KEY_A, 'base64'), iv);
    const ct = Buffer.concat([cipher.update('A123456789', 'utf8'), cipher.final()]);
    const legacy = `v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
    expect(decryptField(legacy)).toBe('A123456789');
    expect(needsReencryption(legacy)).toBe(true);
    process.env.FIELD_ENCRYPTION_KEY = KEY_B;
    expect(() => decryptField(legacy)).toThrow();
    process.env.FIELD_ENCRYPTION_KEYS_PREVIOUS = KEY_A;
    expect(decryptField(legacy)).toBe('A123456789');
  });

  it('金鑰長度錯誤時拒絕啟動', () => {
    process.env.FIELD_ENCRYPTION_KEYS_PREVIOUS = 'c2hvcnQ=';
    expect(() => encryptField('x')).toThrow(/32 bytes/);
  });
});
