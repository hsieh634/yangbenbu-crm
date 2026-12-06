import { z } from 'zod';
import { isoDateSchema, optionalText, uuidSchema, type StaffRef } from './schemas';
import { FOLLOW_UP_CHANNELS, type FollowUpChannel } from './care-plans';

/** 追蹤任務：OPEN → DONE／SKIPPED；預定日已過仍未完成即為逾期 */
export const FOLLOW_UP_STATUSES = ['OPEN', 'DONE', 'SKIPPED'] as const;
export type FollowUpStatus = (typeof FOLLOW_UP_STATUSES)[number];
export const FOLLOW_UP_STATUS_LABELS: Record<FollowUpStatus, string> = {
  OPEN: '待處理',
  DONE: '已完成',
  SKIPPED: '已略過',
};

export const FOLLOW_UP_SOURCES = ['CARE_PLAN', 'VISIT', 'PACKAGE', 'MANUAL'] as const;
export type FollowUpSource = (typeof FOLLOW_UP_SOURCES)[number];
export const FOLLOW_UP_SOURCE_LABELS: Record<FollowUpSource, string> = {
  CARE_PLAN: '調理方案',
  VISIT: '就診後關懷',
  PACKAGE: '療程到期',
  MANUAL: '手動建立',
};

export const CONTACT_OUTCOMES = ['REACHED', 'NO_ANSWER', 'LEFT_MESSAGE'] as const;
export type ContactOutcome = (typeof CONTACT_OUTCOMES)[number];
export const CONTACT_OUTCOME_LABELS: Record<ContactOutcome, string> = {
  REACHED: '已聯絡上',
  NO_ANSWER: '未接聽',
  LEFT_MESSAGE: '已留言',
};

export const followUpListQuerySchema = z.object({
  /** all：某位病患的全部任務（搭配 patientId） */
  view: z.enum(['today', 'overdue', 'upcoming', 'done', 'all']).default('today'),
  assignee: z.enum(['me', 'all']).default('all'),
  patientId: uuidSchema.optional(),
});
export type FollowUpListQuery = z.infer<typeof followUpListQuerySchema>;

export const followUpCreateSchema = z.object({
  patientId: uuidSchema,
  title: z.string().trim().min(1).max(100),
  dueDate: isoDateSchema,
  channel: z.enum(FOLLOW_UP_CHANNELS).default('PHONE'),
  assigneeId: uuidSchema.nullish(),
});
export type FollowUpCreateInput = z.input<typeof followUpCreateSchema>;

/** 記錄一次關懷聯絡；聯絡上即完成任務，可同時安排下一次追蹤 */
export const careContactCreateSchema = z.object({
  channel: z.enum(FOLLOW_UP_CHANNELS),
  outcome: z.enum(CONTACT_OUTCOMES),
  note: optionalText(1000),
  nextFollowUpDate: isoDateSchema.nullish(),
  nextFollowUpTitle: optionalText(100),
});
export type CareContactCreateInput = z.input<typeof careContactCreateSchema>;

export const followUpSkipSchema = z.object({
  reason: z.string().trim().min(1, '請填寫略過原因').max(200),
});

export interface CareContactItem {
  id: string;
  channel: FollowUpChannel;
  outcome: ContactOutcome;
  /** 關懷內容與病患回饋；沒有 follow_up:read 權限時不回傳 */
  note: string | null;
  contactedAt: string;
  staff: StaffRef | null;
}

export interface FollowUpTaskItem {
  id: string;
  patient: { id: string; name: string; chartNo: string; phone: string };
  title: string;
  dueDate: string;
  status: FollowUpStatus;
  overdue: boolean;
  channel: FollowUpChannel;
  source: FollowUpSource;
  assignee: StaffRef | null;
  carePlan: { id: string; title: string } | null;
  completedAt: string | null;
  skipReason: string | null;
  contacts: CareContactItem[];
}

export interface FollowUpCounts {
  today: number;
  overdue: number;
  upcoming: number;
}
