import { z } from 'zod';
import { optionalText, type StaffRef } from './schemas';

/**
 * 健康數據。代碼對應 LOINC，匯出 FHIR Observation 時直接使用（見 fhir.ts）。
 * 血壓以一筆紀錄存收縮壓（value）與舒張壓（value2）。
 */
export const OBSERVATION_TYPES = {
  WEIGHT: { label: '體重', unit: 'kg', loinc: '29463-7', min: 2, max: 400, step: 0.1 },
  BODY_FAT: { label: '體脂率', unit: '%', loinc: '41982-0', min: 1, max: 80, step: 0.1 },
  WAIST: { label: '腰圍', unit: 'cm', loinc: '8280-0', min: 30, max: 250, step: 0.5 },
  BLOOD_PRESSURE: { label: '血壓', unit: 'mmHg', loinc: '85354-9', min: 40, max: 300, step: 1 },
  HEART_RATE: { label: '心跳', unit: '次/分', loinc: '8867-4', min: 20, max: 250, step: 1 },
  SLEEP_HOURS: { label: '睡眠時數', unit: '小時', loinc: '93832-4', min: 0, max: 24, step: 0.5 },
  BLOOD_GLUCOSE: { label: '血糖', unit: 'mg/dL', loinc: '2339-0', min: 20, max: 800, step: 1 },
} as const;
export type ObservationType = keyof typeof OBSERVATION_TYPES;
export const OBSERVATION_TYPE_KEYS = Object.keys(OBSERVATION_TYPES) as ObservationType[];

export const OBSERVATION_SOURCES = ['CLINIC', 'PATIENT', 'HIS'] as const;
export type ObservationSource = (typeof OBSERVATION_SOURCES)[number];

export const observationCreateSchema = z
  .object({
    type: z.enum(OBSERVATION_TYPE_KEYS as [ObservationType, ...ObservationType[]]),
    value: z.number(),
    /** 血壓的舒張壓 */
    value2: z.number().nullish(),
    observedAt: z.iso.datetime({ offset: true }).optional(),
    note: optionalText(200),
  })
  .superRefine((v, ctx) => {
    const spec = OBSERVATION_TYPES[v.type];
    if (v.value < spec.min || v.value > spec.max) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message: `${spec.label}應介於 ${spec.min}–${spec.max} ${spec.unit}`,
      });
    }
    if (v.type === 'BLOOD_PRESSURE') {
      if (v.value2 == null)
        ctx.addIssue({ code: 'custom', path: ['value2'], message: '請輸入舒張壓' });
      else if (v.value2 < 20 || v.value2 >= v.value)
        ctx.addIssue({ code: 'custom', path: ['value2'], message: '舒張壓應低於收縮壓' });
    }
  });
export type ObservationCreateInput = z.input<typeof observationCreateSchema>;

export interface ObservationItem {
  id: string;
  type: ObservationType;
  value: number;
  value2: number | null;
  observedAt: string;
  source: ObservationSource;
  note: string | null;
  recordedBy: StaffRef | null;
}
