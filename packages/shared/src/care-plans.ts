import { z } from 'zod';
import { isoDateSchema, optionalText, uuidSchema, type StaffRef } from './schemas';

/**
 * 調理方案：DRAFT（草稿）→ ACTIVE（執行中）→ COMPLETED（已完成）／REVOKED（中止）
 * 啟用時依「追蹤節點」產生追蹤任務；每次就診完成後 N 天也會產生關懷任務。
 */
export const CARE_PLAN_STATUSES = ['DRAFT', 'ACTIVE', 'COMPLETED', 'REVOKED'] as const;
export type CarePlanStatus = (typeof CARE_PLAN_STATUSES)[number];
export const CARE_PLAN_STATUS_LABELS: Record<CarePlanStatus, string> = {
  DRAFT: '草稿',
  ACTIVE: '執行中',
  COMPLETED: '已完成',
  REVOKED: '已中止',
};

export const FOLLOW_UP_CHANNELS = ['PHONE', 'LINE', 'IN_PERSON'] as const;
export type FollowUpChannel = (typeof FOLLOW_UP_CHANNELS)[number];
export const FOLLOW_UP_CHANNEL_LABELS: Record<FollowUpChannel, string> = {
  PHONE: '電話',
  LINE: 'LINE',
  IN_PERSON: '回診時',
};

const followUpNodeSchema = z.object({
  /** 方案開始後第幾天 */
  dayOffset: z.number().int().min(0).max(730),
  title: z.string().trim().min(1).max(100),
  channel: z.enum(FOLLOW_UP_CHANNELS).default('PHONE'),
});
export type FollowUpNode = z.infer<typeof followUpNodeSchema>;

const textList = z.array(z.string().trim().min(1).max(200)).max(20);

const contentFields = {
  goals: z.string().trim().max(1000),
  treatment: z.string().trim().max(1000),
  dietDo: textList,
  dietAvoid: textList,
  lifestyle: textList,
  /** 穴位按摩說明（病患在 LINE 看得到），例如「神門穴：手腕橫紋尺側凹陷處，按壓 3 分鐘」 */
  acupressure: textList,
  followUps: z.array(followUpNodeSchema).max(30),
  /** 每次就診完成後第幾天產生關懷任務；不設定則不產生 */
  afterVisitDays: z.number().int().min(1).max(30).nullable(),
};

/** 方案內容（加密儲存）。醫師可編輯全部；健康管理師只能編輯飲食與生活建議 */
export const carePlanContentSchema = z.object({
  goals: contentFields.goals.default(''),
  treatment: contentFields.treatment.default(''),
  dietDo: contentFields.dietDo.default([]),
  dietAvoid: contentFields.dietAvoid.default([]),
  lifestyle: contentFields.lifestyle.default([]),
  acupressure: contentFields.acupressure.default([]),
  followUps: contentFields.followUps.default([]),
  afterVisitDays: contentFields.afterVisitDays.default(null),
});
/** 部分更新：沒有預設值，未提供的欄位維持原狀 */
export const carePlanContentPatchSchema = z.object(contentFields).partial();
export type CarePlanContent = z.infer<typeof carePlanContentSchema>;
export type CarePlanContentInput = z.input<typeof carePlanContentSchema>;

/** 健康管理師可以修改的欄位 */
export const LIFESTYLE_FIELDS = ['dietDo', 'dietAvoid', 'lifestyle'] as const;

export const carePlanTemplateUpsertSchema = z.object({
  name: z.string().trim().min(1).max(60),
  durationWeeks: z.number().int().min(1).max(104),
  description: optionalText(300),
  content: carePlanContentSchema,
  isActive: z.boolean().default(true),
});
export type CarePlanTemplateUpsertInput = z.input<typeof carePlanTemplateUpsertSchema>;

export interface CarePlanTemplateItem {
  id: string;
  name: string;
  durationWeeks: number;
  description: string | null;
  content: CarePlanContent;
  isActive: boolean;
}

export const carePlanCreateSchema = z
  .object({
    templateId: uuidSchema.nullish(),
    title: z.string().trim().min(1).max(80),
    startDate: isoDateSchema,
    endDate: isoDateSchema,
    content: carePlanContentSchema.optional(),
  })
  .refine((v) => v.startDate <= v.endDate, '結束日不能早於開始日');
export type CarePlanCreateInput = z.input<typeof carePlanCreateSchema>;

export const carePlanUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(80).optional(),
    startDate: isoDateSchema.optional(),
    endDate: isoDateSchema.optional(),
    content: carePlanContentPatchSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), '沒有要更新的欄位');
export type CarePlanUpdateInput = z.input<typeof carePlanUpdateSchema>;

export const carePlanActivateSchema = z.object({
  /** 追蹤任務的負責人（通常是健康管理師） */
  assigneeId: uuidSchema,
});

export const carePlanCloseSchema = z.object({
  status: z.enum(['COMPLETED', 'REVOKED']),
  reason: optionalText(200),
});

export interface CarePlanItem {
  id: string;
  patientId: string;
  title: string;
  status: CarePlanStatus;
  startDate: string;
  endDate: string;
  content: CarePlanContent;
  templateName: string | null;
  createdBy: StaffRef | null;
  assignee: StaffRef | null;
  activatedAt: string | null;
  closedAt: string | null;
  closeReason: string | null;
  updatedAt: string;
  /** 追蹤任務進度 */
  tasks: { total: number; done: number };
}
