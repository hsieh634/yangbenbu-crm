import { z } from 'zod';
import { apiKeyAllowedIpsSchema } from './security';
import type { ObservationType } from './observations';
import type { Permission } from './permissions';

/**
 * FHIR R4 與臺灣核心實作指引（TW Core IG v1.0.0）。
 * https://twcore.mohw.gov.tw/ig/twcore/
 */
export const FHIR_VERSION = '4.0.1';
export const FHIR_CONTENT_TYPE = 'application/fhir+json';

const TWCORE = 'https://twcore.mohw.gov.tw/ig/twcore/StructureDefinition/';
export const TWCORE_PROFILES = {
  Patient: `${TWCORE}Patient-twcore`,
  Organization: `${TWCORE}Organization-twcore`,
  Practitioner: `${TWCORE}Practitioner-twcore`,
  Encounter: `${TWCORE}Encounter-twcore`,
  VitalSigns: `${TWCORE}Observation-vitalSigns-twcore`,
  BodyWeight: `${TWCORE}Observation-body-weight-twcore`,
  BloodPressure: `${TWCORE}Observation-bloodPressure-twcore`,
  HeartRate: `${TWCORE}Observation-heart-rate-twcore`,
  SimpleObservation: `${TWCORE}Observation-simple-twcore`,
  QuestionnaireResponse: `${TWCORE}QuestionnaireResponse-twcore`,
  MedicationDispense: `${TWCORE}MedicationDispense-twcore`,
  Bundle: `${TWCORE}Bundle-twcore`,
} as const;

/** TW Core 擴充：QuestionnaireResponse.questionnaire 可直接取得問卷定義的網址 */
export const TWCORE_QUESTIONNAIRE_URL_EXT = `${TWCORE}questionnaire-url`;

export const FHIR_SYSTEMS = {
  identifierType: 'http://terminology.hl7.org/CodeSystem/v2-0203',
  /** 內政部：身分證字號 */
  moi: 'http://www.moi.gov.tw',
  /** 移民署：居留證號 */
  immigration: 'http://www.immigration.gov.tw',
  loinc: 'http://loinc.org',
  ucum: 'http://unitsofmeasure.org',
  observationCategory: 'http://terminology.hl7.org/CodeSystem/observation-category',
  actCode: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
} as const;

/** 診所內識別碼的命名空間（病歷號、就診序號）：URN 不隨部署網址改變 */
export function clinicIdentifierSystem(clinicSlug: string, kind: 'chart-no' | 'his-visit-no') {
  return `urn:yangbenbu:${clinicSlug}:${kind}`;
}

/** 健康數據 → FHIR Observation：TW Core profile、類別、UCUM 單位（LOINC 代碼見 OBSERVATION_TYPES） */
export const OBSERVATION_FHIR: Record<
  ObservationType,
  { profile: string; category: string; ucum: string }
> = {
  WEIGHT: { profile: TWCORE_PROFILES.BodyWeight, category: 'vital-signs', ucum: 'kg' },
  BLOOD_PRESSURE: {
    profile: TWCORE_PROFILES.BloodPressure,
    category: 'vital-signs',
    ucum: 'mm[Hg]',
  },
  HEART_RATE: { profile: TWCORE_PROFILES.HeartRate, category: 'vital-signs', ucum: '/min' },
  BODY_FAT: { profile: TWCORE_PROFILES.SimpleObservation, category: 'exam', ucum: '%' },
  WAIST: { profile: TWCORE_PROFILES.SimpleObservation, category: 'exam', ucum: 'cm' },
  SLEEP_HOURS: { profile: TWCORE_PROFILES.SimpleObservation, category: 'activity', ucum: 'h' },
  BLOOD_GLUCOSE: {
    profile: TWCORE_PROFILES.SimpleObservation,
    category: 'laboratory',
    ucum: 'mg/dL',
  },
};
/** 血壓的收縮壓／舒張壓 component */
export const LOINC_SYSTOLIC = '8480-6';
export const LOINC_DIASTOLIC = '8462-4';

/** FHIR 資源（只描述共同欄位，其餘依各資源規格） */
export interface FhirResource {
  resourceType: string;
  id?: string;
  meta?: { versionId?: string; profile?: string[]; lastUpdated?: string };
  [key: string]: unknown;
}

export interface FhirBundle extends FhirResource {
  resourceType: 'Bundle';
  type: 'searchset' | 'collection';
  timestamp: string;
  total?: number;
  entry: { fullUrl: string; resource: FhirResource; search?: { mode: 'match' | 'include' } }[];
}

// ── 介接 API 金鑰 ─────────────────────────────────────────────────────
/** API 金鑰的權限固定為唯讀，且不含完整身分證字號、醫師欄位 */
export const API_KEY_PERMISSIONS: readonly Permission[] = [
  'patient:read',
  'patient:read_contact',
  'appointment:read',
  'visit:read',
  'health:read',
  'medication:read',
];
/** 金鑰前綴：外洩時容易被掃描工具辨識 */
export const API_KEY_PREFIX = 'ybk_';

/**
 * 金鑰權限範圍。建立時勾選，之後不能修改（要改就換一把金鑰），
 * 實際權限另與建立者目前的角色取交集。
 */
export const API_KEY_SCOPES = ['fhir:read', 'fhir:write', 'import:write'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
export const API_KEY_SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'fhir:read': '讀取 FHIR 資料',
  'fhir:write': 'HIS 回寫（FHIR）',
  'import:write': 'HIS 資料匯入',
};
export const API_KEY_SCOPE_PERMISSIONS: Record<ApiKeyScope, readonly Permission[]> = {
  'fhir:read': API_KEY_PERMISSIONS,
  // 只能以 FHIR 新增健康數據、把就診標為完成／取消並填 HIS 就診序號；不能讀取、也不能呼叫其他 API
  'fhir:write': ['his:write'],
  'import:write': ['data:import'],
};

export const apiKeyCreateSchema = z.object({
  name: z.string().trim().min(1, '請輸入名稱').max(50),
  /** 允許的來源 IP 或網段；不填代表不限制 */
  allowedIps: apiKeyAllowedIpsSchema.optional().default([]),
  scopes: z
    .array(z.enum(API_KEY_SCOPES))
    .min(1, '至少選擇一項權限')
    .optional()
    .default(['fhir:read'])
    .transform((list) => API_KEY_SCOPES.filter((s) => list.includes(s))),
});
export type ApiKeyCreateInput = z.input<typeof apiKeyCreateSchema>;

export interface ApiKeyItem {
  id: string;
  name: string;
  /** 金鑰開頭幾碼，用來辨認是哪一把 */
  prefix: string;
  createdAt: string;
  createdBy: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  allowedIps: string[];
  scopes: ApiKeyScope[];
}

/** 同步程式用來確認金鑰與連線是否正確 */
export interface ApiKeyInfo {
  clinic: string;
  name: string;
  scopes: ApiKeyScope[];
}

export interface ApiKeyCreated extends ApiKeyItem {
  /** 完整金鑰只在建立時回傳一次 */
  key: string;
}

// ── FHIR Bulk Data（$export）─────────────────────────────────────────
export const FHIR_NDJSON_CONTENT_TYPE = 'application/fhir+ndjson';
/** 匯出檔保留時間 */
export const BULK_EXPORT_TTL_HOURS = 24;

export type BulkExportStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export const BULK_EXPORT_STATUS_LABELS: Record<BulkExportStatus, string> = {
  QUEUED: '排隊中',
  RUNNING: '產生中',
  COMPLETED: '完成',
  FAILED: '失敗',
  CANCELLED: '已取消',
};

export interface BulkExportJobItem {
  id: string;
  status: BulkExportStatus;
  types: string[];
  since: string | null;
  createdAt: string;
  completedAt: string | null;
  expiresAt: string;
  error: string | null;
  files: { type: string; count: number; url: string }[];
}
