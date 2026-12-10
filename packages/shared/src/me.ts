import { z } from 'zod';
import { isoDateSchema, uuidSchema, type StaffRef } from './schemas';
import type { AppointmentStatus, VisitStatus } from './visit-status';
import type { ScoreResult, QuestionnaireDefinition, Answers } from './questionnaires';

/**
 * 病患端（LINE LIFF）API 型別。所有 /me/* 端點只能存取 Session 對應的病患本人資料。
 */

export const clinicSlugSchema = z.string().regex(/^[a-z0-9-]{2,40}$/, '診所代碼格式不正確');

export const lineLoginSchema = z.object({
  clinicSlug: clinicSlugSchema,
  idToken: z.string().min(20).max(4000),
});

/** 示範站專用：沒有設定 LINE 的示範診所，可模擬 LINE 登入 */
export const demoLineLoginSchema = z.object({
  clinicSlug: clinicSlugSchema,
  persona: z.enum(['bound', 'new']),
});

export const bindSchema = z.object({
  phone: z
    .string()
    .trim()
    .regex(/^[0-9+\-() ]{6,20}$/, '請輸入手機號碼'),
  birthDate: isoDateSchema,
  consent: z.literal(true, '請閱讀並同意個資條款'),
});
export type BindInput = z.input<typeof bindSchema>;

export interface MeClinicInfo {
  clinic: { name: string; slug: string };
  /** 已設定 LIFF：病患端走正式 LINE 登入 */
  liffId: string | null;
  /** 示範站且未設定 LINE：可模擬 LINE 登入 */
  demoLogin: boolean;
}

export interface MeProfile {
  bound: boolean;
  lineDisplayName: string | null;
  clinic: { name: string; slug: string };
  patient: { name: string; chartNo: string } | null;
  /** 綁定失敗太多次被暫時鎖定時的解鎖時間 */
  bindLockedUntil: string | null;
}

export interface MeQueue {
  status: VisitStatus;
  doctor: StaffRef | null;
  /** 同一位醫師、比您早報到且還在等候的人數 */
  ahead: number;
  checkedInAt: string;
}

export interface MeAppointment {
  id: string;
  startAt: string;
  doctor: StaffRef;
  service: { id: string; name: string } | null;
  status: AppointmentStatus;
  /** 預約時間 2 小時前可以自行取消 */
  cancellable: boolean;
}

export interface MePackage {
  id: string;
  name: string;
  remaining: number;
  total: number;
  expiresOn: string;
}

export interface MeHome {
  nextAppointment: MeAppointment | null;
  queue: MeQueue | null;
  packages: MePackage[];
  constitution: { summary: string | null; submittedAt: string } | null;
  carePlan: { title: string; week: number; totalWeeks: number; highlights: string[] } | null;
  nextDispense: { name: string; nextEligibleOn: string } | null;
  pendingQuestionnaires: number;
}

export const meBookSchema = z.object({
  doctorId: uuidSchema,
  startAt: z.iso.datetime({ offset: true }),
  serviceId: uuidSchema.nullish(),
});
export type MeBookInput = z.input<typeof meBookSchema>;

/** 病患一次最多保留幾筆未來的預約（避免佔位） */
export const MAX_PATIENT_UPCOMING = 3;

export interface MeInvite {
  id: string;
  template: { id: string; name: string; description: string | null };
  createdAt: string;
  expiresAt: string;
  hasDraft: boolean;
}

export interface MeInviteDetail extends MeInvite {
  definition: QuestionnaireDefinition;
  draft: Answers;
}

export const meDraftSchema = z.object({ answers: z.record(z.string(), z.unknown()) });

export interface MeQuestionnaireResult {
  id: string;
  templateName: string;
  submittedAt: string;
  result: ScoreResult;
}

export interface MeCarePlan {
  title: string;
  startDate: string;
  endDate: string;
  week: number;
  totalWeeks: number;
  goals: string;
  treatment: string;
  dietDo: string[];
  dietAvoid: string[];
  lifestyle: string[];
  acupressure: string[];
}

export interface MeDispense {
  id: string;
  name: string;
  days: number;
  dispensedOn: string;
  nextEligibleOn: string;
}

/** 病患可以自行記錄的健康數據 */
export const PATIENT_OBSERVATION_TYPES = [
  'WEIGHT',
  'BLOOD_PRESSURE',
  'SLEEP_HOURS',
  'BLOOD_GLUCOSE',
] as const;

// ── 後台：LINE 設定與訊息 ────────────────────────────────────────────
export const lineSettingsSchema = z.object({
  lineLoginChannelId: z
    .string()
    .trim()
    .regex(/^\d{6,20}$/, 'Channel ID 為數字')
    .nullish(),
  liffId: z
    .string()
    .trim()
    .regex(/^\d{6,20}-[A-Za-z0-9]{6,20}$/, 'LIFF ID 格式應為 1234567890-AbCdEfGh')
    .nullish(),
  /** 只寫不讀：送出新值才會更新；空字串代表清除 */
  channelSecret: z
    .string()
    .trim()
    .regex(/^([0-9a-f]{32})?$/, 'Channel secret 為 32 碼英數字')
    .optional(),
  accessToken: z.string().trim().max(500).optional(),
});
export type LineSettingsInput = z.input<typeof lineSettingsSchema>;

export interface LineSettings {
  lineLoginChannelId: string | null;
  liffId: string | null;
  hasChannelSecret: boolean;
  hasAccessToken: boolean;
  /** 貼到 LINE Developers 的 Webhook URL（路徑） */
  webhookPath: string;
  /** LIFF Endpoint URL（路徑） */
  liffPath: string;
}

export const MESSAGE_KINDS = [
  'APPOINTMENT_REMINDER',
  'QUESTIONNAIRE_INVITE',
  'PACKAGE_REMINDER',
  'DISPENSE_REMINDER',
  'CARE_MESSAGE',
  'WELCOME',
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];
export const MESSAGE_KIND_LABELS: Record<MessageKind, string> = {
  APPOINTMENT_REMINDER: '預約提醒',
  QUESTIONNAIRE_INVITE: '問卷邀請',
  PACKAGE_REMINDER: '療程提醒',
  DISPENSE_REMINDER: '領藥提醒',
  CARE_MESSAGE: '關懷訊息',
  WELCOME: '歡迎訊息',
};

export type MessageStatus = 'QUEUED' | 'SENT' | 'SIMULATED' | 'FAILED' | 'SKIPPED';
export const MESSAGE_STATUS_LABELS: Record<MessageStatus, string> = {
  QUEUED: '排隊中',
  SENT: '已送出',
  SIMULATED: '模擬送出',
  FAILED: '失敗',
  SKIPPED: '略過',
};

export interface OutboundMessageItem {
  id: string;
  kind: MessageKind;
  status: MessageStatus;
  patient: { id: string; name: string; chartNo: string };
  body: string;
  link: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

export const inviteCreateSchema = z.object({ templateId: uuidSchema });

export const careMessageSchema = z.object({
  text: z.string().trim().min(1, '請輸入訊息').max(500),
});

export interface LineBindingInfo {
  bound: boolean;
  displayName: string | null;
  boundAt: string | null;
  blocked: boolean;
}

/** 示範資料中「已綁定」的 LINE 帳號（示範站模擬登入使用） */
export function demoBoundLineUserId(clinicSlug: string): string {
  return `Udemo-bound-${clinicSlug}`;
}
