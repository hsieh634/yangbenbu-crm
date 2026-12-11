import { z } from 'zod';
import type { Permission } from './permissions';

/**
 * SMART on FHIR（App Launch，病患獨立啟動）：病患在 LINE 的「我的養本簿」授權第三方 App，
 * App 以 OAuth 2.0 授權碼＋PKCE 取得 token 後，只能讀取病患本人的資料。
 */
export const SMART_CLIENT_ID_PREFIX = 'smart_';
export const SMART_ACCESS_TOKEN_PREFIX = 'ybs_';
export const SMART_CODE_TTL_SECONDS = 120;
export const SMART_ACCESS_TTL_SECONDS = 3600;
export const SMART_REFRESH_TTL_DAYS = 30;
/** 授權請求（App 導向 → 病患同意）的有效時間 */
export const SMART_REQUEST_TTL_SECONDS = 600;
export const SMART_APPS_MAX = 10;

/** 病患本人資料中可以授權給 App 的資源，以及對應的權限 */
export const SMART_RESOURCES = {
  Patient: ['patient:read', 'patient:read_contact'],
  Observation: ['health:read'],
  QuestionnaireResponse: ['health:read'],
  Encounter: ['visit:read'],
  Appointment: ['appointment:read'],
  MedicationDispense: ['medication:read'],
} as const satisfies Record<string, readonly Permission[]>;
export type SmartResource = keyof typeof SMART_RESOURCES;
export const SMART_RESOURCE_TYPES = Object.keys(SMART_RESOURCES) as SmartResource[];

/** 授權畫面上給病患看的說明 */
export const SMART_RESOURCE_LABELS: Record<SmartResource, string> = {
  Patient: '基本資料與聯絡方式（不含身分證字號）',
  Observation: '健康數據（血壓、體重等）',
  QuestionnaireResponse: '問卷作答與體質判定',
  Encounter: '就診紀錄（日期、醫師、服務項目）',
  Appointment: '預約',
  MedicationDispense: '領藥紀錄',
};
export const SMART_OFFLINE_LABEL = `長期存取：App 可在 ${SMART_REFRESH_TTL_DAYS} 天內不經重新授權持續讀取`;

/** App 可以申請的 scope（每種資源一個，SMART v2 寫法），另有 offline_access */
export const SMART_APP_SCOPES = [
  ...SMART_RESOURCE_TYPES.map((t) => `patient/${t}.rs`),
  'offline_access',
] as const;

const PATIENT_SCOPE = /^patient\/(\*|[A-Za-z]+)\.(read|rs|r|s)$/;

export interface ParsedSmartScopes {
  /** 實際核准的 scope（原樣回傳給 App） */
  granted: string[];
  resources: SmartResource[];
  offline: boolean;
}

/**
 * 解析 App 申請的 scope，並限制在 App 註冊時允許的範圍內。
 * 支援 SMART v1（patient/Observation.read）與 v2（patient/Observation.rs）寫法、patient/*；
 * launch/patient 永遠核准（本系統只有病患獨立啟動）；不支援的 scope（user/、system/、寫入）直接略過，
 * 依 OAuth 規範核准範圍可以小於申請範圍。
 */
export function parseSmartScopes(requested: string, allowed: readonly string[]): ParsedSmartScopes {
  const allowedResources = new Set(
    allowed
      .map((s) => PATIENT_SCOPE.exec(s)?.[1])
      .filter((t): t is SmartResource => !!t && t in SMART_RESOURCES),
  );
  const granted: string[] = [];
  const resources = new Set<SmartResource>();
  let offline = false;
  for (const s of requested.split(/\s+/).filter(Boolean)) {
    if (s === 'launch/patient') {
      granted.push(s);
      continue;
    }
    if (s === 'offline_access') {
      if (allowed.includes('offline_access')) {
        offline = true;
        granted.push(s);
      }
      continue;
    }
    const m = PATIENT_SCOPE.exec(s);
    if (!m) continue;
    // 只開放讀取：v2 的 .s（只搜尋）也需要讀取權限才能回傳內容，一併視為讀取
    const types = m[1] === '*' ? SMART_RESOURCE_TYPES : [m[1] as SmartResource];
    const ok = types.filter((t) => t in SMART_RESOURCES && allowedResources.has(t));
    if (ok.length === 0) continue;
    for (const t of ok) resources.add(t);
    if (m[1] === '*' && ok.length < types.length) granted.push(...ok.map((t) => `patient/${t}.rs`));
    else granted.push(s);
  }
  return {
    granted: [...new Set(granted)],
    resources: SMART_RESOURCE_TYPES.filter((t) => resources.has(t)),
    offline,
  };
}

/** 核准的資源 → 權限（認證時使用） */
export function smartPermissions(resources: readonly string[]): Permission[] {
  const out = new Set<Permission>();
  for (const r of resources) {
    const perms = SMART_RESOURCES[r as SmartResource];
    if (perms) for (const p of perms) out.add(p);
  }
  return [...out];
}

/** 核准的 scope 字串 → 資源 */
export function smartResourcesOf(scopes: readonly string[]): SmartResource[] {
  return parseSmartScopes(scopes.join(' '), [...SMART_APP_SCOPES]).resources;
}

const redirectUriSchema = z
  .string()
  .trim()
  .refine((v) => {
    // 共用套件不依賴 DOM／Node 的 URL 類別：以規則判斷
    if (v.includes('#') || /\s/.test(v) || v.length > 500) return false;
    if (/^https:\/\/[^/?#@\s]+(\/|$|\?)/i.test(v) || /^https:\/\/[^/?#@\s]+$/i.test(v)) return true;
    // 開發用：本機
    return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$|\?)/i.test(v);
  }, '導向網址必須是 https（開發時可用 http://localhost），且不能有 #');

export const smartAppCreateSchema = z.object({
  name: z.string().trim().min(1, '請輸入 App 名稱').max(40, 'App 名稱最多 40 字'),
  redirectUris: z.array(redirectUriSchema).min(1, '至少填一個導向網址').max(5, '最多 5 個導向網址'),
  confidential: z.boolean().default(false),
  scopes: z
    .array(z.enum(SMART_APP_SCOPES as unknown as [string, ...string[]]))
    .refine((s) => s.some((x) => x !== 'offline_access'), '至少選擇一種資料'),
});
export type SmartAppCreateInput = z.input<typeof smartAppCreateSchema>;

export interface SmartAppItem {
  id: string;
  clientId: string;
  name: string;
  redirectUris: string[];
  confidential: boolean;
  scopes: string[];
  activeGrants: number;
  createdAt: string;
  revokedAt: string | null;
}

export interface SmartAppCreated extends SmartAppItem {
  /** 機密用戶端的密鑰，只在建立時顯示一次 */
  clientSecret: string | null;
}

/** 病患端授權畫面 */
export interface SmartAuthorizeInfo {
  appName: string;
  clinicName: string;
  resources: SmartResource[];
  offline: boolean;
  redirectHost: string;
}

/** 病患端：已授權的 App */
export interface SmartGrantItem {
  id: string;
  appName: string;
  resources: SmartResource[];
  offline: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export const smartDecisionSchema = z.object({
  request: z.string().min(1).max(4000),
  approve: z.boolean(),
});
