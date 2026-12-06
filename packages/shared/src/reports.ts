import { z } from 'zod';
import { isoDateSchema } from './schemas';

export const REPORT_TYPES = ['operations', 'packages', 'retention', 'follow-ups'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export const REPORT_LABELS: Record<ReportType, string> = {
  operations: '營運',
  packages: '療程',
  retention: '回診率',
  'follow-ups': '診後追蹤',
};

export const reportQuerySchema = z
  .object({
    from: isoDateSchema,
    to: isoDateSchema,
    format: z.enum(['json', 'csv']).default('json'),
  })
  .refine((v) => v.from <= v.to, '起始日期不可晚於結束日期')
  .refine(
    (v) => new Date(v.to).getTime() - new Date(v.from).getTime() <= 366 * 86_400_000,
    '查詢區間最多一年',
  );
export type ReportQuery = z.infer<typeof reportQuerySchema>;

/** 報表通用格式：摘要數字 + 表格（前端顯示與 CSV 匯出共用） */
export interface ReportResult {
  type: ReportType;
  from: string;
  to: string;
  /** 醫師只能看本人的營運數據 */
  scope: 'clinic' | 'self';
  summary: { label: string; value: string; hint?: string }[];
  table: {
    columns: { key: string; label: string; numeric?: boolean }[];
    rows: Record<string, string | number>[];
  };
  /** 圖表用的時間序列（每日） */
  series?: { label: string; points: { date: string; value: number }[] }[];
}
