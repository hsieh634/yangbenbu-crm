import { describe, expect, it } from 'vitest';
import { OBSERVATION_FHIR, OBSERVATION_TYPE_KEYS, OBSERVATION_TYPES } from '../src';
import { API_KEY_PERMISSIONS } from '../src/fhir';
import { permissionsFor } from '../src/permissions';

describe('FHIR 對應', () => {
  it('每種健康數據都有 LOINC 代碼、TW Core profile 與 UCUM 單位', () => {
    for (const t of OBSERVATION_TYPE_KEYS) {
      expect(OBSERVATION_TYPES[t].loinc).toMatch(/^\d+-\d$/);
      expect(OBSERVATION_FHIR[t].profile).toMatch(/^https:\/\/twcore\.mohw\.gov\.tw\//);
      expect(OBSERVATION_FHIR[t].ucum).not.toBe('');
    }
    // 生命徵象使用 TW Core 的專屬 profile
    expect(OBSERVATION_FHIR.BLOOD_PRESSURE.category).toBe('vital-signs');
    expect(OBSERVATION_FHIR.WEIGHT.profile).toMatch(/body-weight/);
  });

  it('API 金鑰的權限是唯讀，且不含完整身分證字號', () => {
    expect(
      API_KEY_PERMISSIONS.every((p) => p.endsWith(':read') || p === 'patient:read_contact'),
    ).toBe(true);
    expect(API_KEY_PERMISSIONS).not.toContain('patient:read_national_id');
  });

  it('只有管理者能匯出、匯入與管理金鑰', () => {
    for (const p of ['data:export', 'data:import', 'integration:manage'] as const) {
      expect(permissionsFor('ADMIN')).toContain(p);
      for (const role of ['DOCTOR', 'FRONT_DESK', 'CLINICAL_ASSISTANT', 'HEALTH_MANAGER'] as const)
        expect(permissionsFor(role)).not.toContain(p);
    }
  });
});
