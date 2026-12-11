import { describe, expect, it } from 'vitest';
import { parseSmartScopes, SMART_APP_SCOPES, smartAppCreateSchema, smartPermissions } from '../src';

const ALL = [...SMART_APP_SCOPES];

describe('SMART scope', () => {
  it('支援 v1 與 v2 寫法，launch/patient 永遠核准', () => {
    const r = parseSmartScopes('launch/patient patient/Observation.read patient/Patient.rs', ALL);
    expect(r.resources).toEqual(['Patient', 'Observation']);
    expect(r.granted).toEqual(['launch/patient', 'patient/Observation.read', 'patient/Patient.rs']);
    expect(r.offline).toBe(false);
  });

  it('不支援的 scope（寫入、user/、system/、未開放的資源）略過', () => {
    const r = parseSmartScopes(
      'patient/Observation.cruds user/Patient.read system/*.read patient/CarePlan.read openid',
      ALL,
    );
    expect(r.resources).toEqual([]);
    expect(r.granted).toEqual([]);
  });

  it('限制在 App 註冊時允許的範圍；patient/* 展開為允許的資源', () => {
    const allowed = ['patient/Patient.rs', 'patient/Observation.rs'];
    const r = parseSmartScopes('patient/*.read offline_access patient/Encounter.rs', allowed);
    expect(r.resources).toEqual(['Patient', 'Observation']);
    expect(r.granted).toEqual(['patient/Patient.rs', 'patient/Observation.rs']);
    expect(r.offline).toBe(false);
    expect(parseSmartScopes('patient/*.rs offline_access', ALL).granted).toEqual([
      'patient/*.rs',
      'offline_access',
    ]);
  });

  it('資源對應權限：病患資料不含身分證字號', () => {
    expect(smartPermissions(['Patient', 'Observation']).sort()).toEqual([
      'health:read',
      'patient:read',
      'patient:read_contact',
    ]);
  });

  it('導向網址必須是 https 或本機', () => {
    const base = { name: 'App', scopes: ['patient/Patient.rs'] };
    expect(
      smartAppCreateSchema.safeParse({ ...base, redirectUris: ['https://app.example/cb'] }).success,
    ).toBe(true);
    expect(
      smartAppCreateSchema.safeParse({ ...base, redirectUris: ['http://localhost:5173/cb'] })
        .success,
    ).toBe(true);
    expect(
      smartAppCreateSchema.safeParse({ ...base, redirectUris: ['http://app.example/cb'] }).success,
    ).toBe(false);
    expect(
      smartAppCreateSchema.safeParse({ ...base, redirectUris: ['https://app.example/cb#x'] })
        .success,
    ).toBe(false);
    expect(
      smartAppCreateSchema.safeParse({
        name: 'App',
        redirectUris: ['https://a.example'],
        scopes: ['offline_access'],
      }).success,
    ).toBe(false);
  });
});
