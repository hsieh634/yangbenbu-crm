import { describe, expect, it } from 'vitest';
import { apiKeyAllowedIpsSchema, isIpOrCidr, securityAlertSummary } from '../src/security';

describe('isIpOrCidr', () => {
  it.each([
    '203.0.113.10',
    '203.0.113.0/24',
    '0.0.0.0/0',
    '2001:db8::1',
    '2001:db8::/32',
    '::1',
    '::',
    'fe80::1:2:3:4',
    '::ffff:192.0.2.1',
    '2001:0db8:0000:0000:0000:0000:0000:0001',
  ])('接受 %s', (v) => expect(isIpOrCidr(v)).toBe(true));

  it.each([
    '',
    '300.1.1.1',
    '1.2.3',
    '01.2.3.4',
    '1.2.3.4/33',
    '1.2.3.4/',
    '1.2.3.4/24/1',
    '2001:db8::/129',
    '2001:db8:::1',
    '1::2::3',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4:5:6:7',
    'gggg::1',
    'localhost',
  ])('拒絕 %s', (v) => expect(isIpOrCidr(v)).toBe(false));
});

describe('apiKeyAllowedIpsSchema', () => {
  it('去除空白、空字串與重複', () => {
    expect(apiKeyAllowedIpsSchema.parse([' 1.2.3.4 ', '', '1.2.3.4', '10.0.0.0/8'])).toEqual([
      '1.2.3.4',
      '10.0.0.0/8',
    ]);
  });
  it('格式錯誤或超過 20 筆會失敗', () => {
    expect(apiKeyAllowedIpsSchema.safeParse(['abc']).success).toBe(false);
    const many = Array.from({ length: 21 }, (_, i) => `10.0.0.${i}`);
    expect(apiKeyAllowedIpsSchema.safeParse(many).success).toBe(false);
  });
});

it('securityAlertSummary 以白話描述告警', () => {
  expect(securityAlertSummary('BULK_PATIENT_ACCESS', 42)).toBe(
    '15 分鐘內查看了 42 位不同病患的資料',
  );
  expect(securityAlertSummary('AFTER_HOURS_ACCESS', 6)).toContain('22:00–06:00');
});
