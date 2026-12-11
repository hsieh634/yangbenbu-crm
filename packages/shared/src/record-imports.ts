import { z } from 'zod';
import { IMPORT_LIMITS, mapImportHeaders, parseCsv, parseImportDate } from './imports';
import { normalizeTaiwanId } from './taiwan-id';

/**
 * HIS 預約與領藥紀錄匯入（CSV）。
 * 以病歷號（或身分證字號）對應到已建檔的病患，所以要先匯入病患名單。
 * 解析與逐列驗證在這裡；比對病患、醫師與重複資料在 API 端進行。
 */
export const RECORD_IMPORT_KINDS = ['appointments', 'medications'] as const;
export type RecordImportKind = (typeof RECORD_IMPORT_KINDS)[number];

export const RECORD_IMPORT_KIND_LABELS: Record<RecordImportKind, string> = {
  appointments: '預約',
  medications: '領藥紀錄',
};

const PATIENT_COLUMNS = {
  chartNo: {
    label: '病歷號',
    aliases: ['病歷號', '病歷號碼', '病歷編號', '病歷', 'chartno', 'mrn'],
  },
  nationalId: {
    label: '身分證字號',
    aliases: ['身分證字號', '身份證字號', '身分證號', '身份證號', '身分證', '身份證', 'nationalid'],
  },
} as const;

export const RECORD_IMPORT_COLUMNS = {
  appointments: {
    ...PATIENT_COLUMNS,
    date: {
      label: '預約日期',
      aliases: ['預約日期', '看診日期', '就診日期', '掛號日期', '日期', 'date'],
    },
    time: {
      label: '時間',
      aliases: ['預約時間', '看診時間', '時間', '時段', 'time'],
    },
    doctor: {
      label: '醫師',
      aliases: ['醫師', '看診醫師', '醫師姓名', '主治醫師', '醫生', 'doctor'],
    },
    service: { label: '服務項目', aliases: ['服務項目', '診療項目', '項目', '服務', 'service'] },
    duration: { label: '時長（分鐘）', aliases: ['時長分鐘', '時長', '分鐘', 'duration'] },
    note: { label: '備註', aliases: ['備註', '說明', 'note', 'memo'] },
  },
  medications: {
    ...PATIENT_COLUMNS,
    dispensedOn: {
      label: '領藥日期',
      aliases: ['領藥日期', '調劑日期', '給藥日期', '開立日期', '日期', 'date'],
    },
    days: {
      label: '天數',
      aliases: ['給藥天數', '用藥天數', '天數', '藥日數', '日份', 'days'],
    },
    name: {
      label: '藥品名稱',
      aliases: ['藥品名稱', '處方名稱', '藥品', '處方', '藥名', 'name'],
    },
    rxNo: {
      label: '處方號',
      aliases: ['處方號', '處方箋號', '處方編號', '領藥號', 'rxno'],
    },
    note: { label: '備註', aliases: ['備註', '說明', 'note', 'memo'] },
  },
} as const;

type ColumnsOf<K extends RecordImportKind> = keyof (typeof RECORD_IMPORT_COLUMNS)[K];
export type RecordImportColumn = ColumnsOf<'appointments'> | ColumnsOf<'medications'>;

/** 必要欄位；病歷號與身分證字號至少要有一個（另外檢查） */
const REQUIRED: { [K in RecordImportKind]: ColumnsOf<K>[] } = {
  appointments: ['date', 'time', 'doctor'],
  medications: ['dispensedOn', 'days'],
};

/** 匯入領藥紀錄時未填藥品名稱的預設值 */
export const DEFAULT_IMPORTED_MEDICATION_NAME = '中藥（HIS 匯入）';
export const IMPORT_MAX_MEDICATION_DAYS = 90;

export const recordImportRequestSchema = z.object({
  csv: z
    .string()
    .min(1, '檔案是空的')
    .max(IMPORT_LIMITS.maxChars, '檔案太大，請分批匯入（每次最多 2000 筆）'),
});
export type RecordImportRequest = z.input<typeof recordImportRequestSchema>;

/** 時間：09:30、9:30、0930、930、上午9:30、下午2:00、14點30分 */
export function parseImportTime(raw: string): string | null {
  let s = raw.trim().replace(/\s/g, '');
  if (!s) return null;
  let pm = false;
  let am = false;
  if (/^(下午|晚上|PM)/i.test(s)) pm = true;
  if (/^(上午|早上|AM)/i.test(s)) am = true;
  s = s.replace(/^(上午|早上|下午|晚上|AM|PM)/i, '').replace(/(AM|PM)$/i, (m) => {
    if (m.toUpperCase() === 'PM') pm = true;
    else am = true;
    return '';
  });
  const m =
    /^(\d{1,2})[:：](\d{2})(?:[:：]\d{2})?$/.exec(s) ??
    /^(\d{1,2})點(?:(\d{1,2})分?)?$/.exec(s) ??
    /^(\d{1,2})(\d{2})$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (pm && h < 12) h += 12;
  if (am && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/** 醫師姓名去掉稱謂（陳柏翰醫師、陳柏翰 院長 → 陳柏翰） */
export function normalizeDoctorName(raw: string): string {
  return raw
    .replace(/\s/g, '')
    .replace(/(醫師|醫生|院長|主任|中醫師|Dr\.?)$/i, '')
    .replace(/^(Dr\.?)/i, '');
}

export interface ParsedAppointmentRow {
  kind: 'appointments';
  line: number;
  chartNo: string | null;
  nationalId: string | null;
  data: {
    date: string;
    time: string;
    doctorName: string;
    service: string | null;
    durationMinutes: number | null;
    note: string | null;
  } | null;
  errors: string[];
}

export interface ParsedMedicationRow {
  kind: 'medications';
  line: number;
  chartNo: string | null;
  nationalId: string | null;
  data: {
    dispensedOn: string;
    days: number;
    name: string;
    rxNo: string | null;
    note: string | null;
  } | null;
  errors: string[];
}

export type ParsedRecordRow = ParsedAppointmentRow | ParsedMedicationRow;

export interface ParsedRecordImport {
  kind: RecordImportKind;
  headers: string[];
  mapping: Partial<Record<RecordImportColumn, number>>;
  unmapped: string[];
  missingColumns: RecordImportColumn[];
  rows: ParsedRecordRow[];
}

const text = (v: string, max: number) => (v ? v.slice(0, max) : null);

/** 把 CSV 轉成預約或領藥紀錄並逐列驗證（日期、時間、天數格式） */
export function parseRecordImport(
  kind: RecordImportKind,
  csvText: string,
  maxRows: number = IMPORT_LIMITS.maxRows,
): ParsedRecordImport {
  const [headerRow = [], ...body] = parseCsv(csvText);
  const headers = headerRow.map((h) => h.trim());
  const columns = RECORD_IMPORT_COLUMNS[kind] as Record<string, { aliases: readonly string[] }>;
  const { mapping, unmapped } = mapImportHeaders<string>(headers, columns);
  const missingColumns = (REQUIRED[kind] as string[]).filter(
    (c) => mapping[c] === undefined,
  ) as RecordImportColumn[];
  if (mapping.chartNo === undefined && mapping.nationalId === undefined)
    missingColumns.unshift('chartNo');
  const result = {
    kind,
    headers,
    mapping: mapping as Partial<Record<RecordImportColumn, number>>,
    unmapped,
    missingColumns,
  };
  if (missingColumns.length > 0 || body.length > maxRows) return { ...result, rows: [] };

  const rows = body.map((cells, i): ParsedRecordRow => {
    const line = i + 2;
    const get = (c: string) => {
      const idx = mapping[c];
      return idx === undefined ? '' : (cells[idx] ?? '').trim();
    };
    const errors: string[] = [];
    const chartNo = get('chartNo') || null;
    const idRaw = get('nationalId');
    const nationalId = idRaw ? normalizeTaiwanId(idRaw) : null;
    if (!chartNo && !nationalId) errors.push('缺少病歷號或身分證字號');

    if (kind === 'appointments') {
      const dateRaw = get('date');
      let timeRaw = get('time');
      // 日期欄位也可能直接帶時間（2026/12/15 09:30）
      const [datePart = '', inlineTime] = dateRaw.split(/\s+/);
      if (!timeRaw && inlineTime) timeRaw = inlineTime;
      const date = parseImportDate(datePart);
      const time = parseImportTime(timeRaw);
      const doctorName = normalizeDoctorName(get('doctor'));
      const durationRaw = get('duration');
      const duration = durationRaw ? Number(durationRaw.replace(/分鐘?$/, '')) : null;
      if (!dateRaw) errors.push('缺少預約日期');
      else if (!date) errors.push(`日期「${dateRaw}」無法辨識`);
      if (!timeRaw) errors.push('缺少時間');
      else if (!time) errors.push(`時間「${timeRaw}」無法辨識`);
      if (!doctorName) errors.push('缺少醫師');
      if (duration !== null && (!Number.isInteger(duration) || duration < 5 || duration > 240))
        errors.push(`時長「${durationRaw}」需為 5 到 240 分鐘`);
      return {
        kind,
        line,
        chartNo,
        nationalId,
        errors,
        data:
          errors.length === 0
            ? {
                date: date!,
                time: time!,
                doctorName,
                service: text(get('service'), 50),
                durationMinutes: duration,
                note: text(get('note'), 200),
              }
            : null,
      };
    }

    const dateRaw = get('dispensedOn');
    const dispensedOn = parseImportDate(dateRaw.split(/\s+/)[0] ?? '');
    const daysRaw = get('days');
    const days = Number(daysRaw.replace(/[天日份]+$/, ''));
    if (!dateRaw) errors.push('缺少領藥日期');
    else if (!dispensedOn) errors.push(`日期「${dateRaw}」無法辨識`);
    if (!daysRaw) errors.push('缺少天數');
    else if (!Number.isInteger(days) || days < 1 || days > IMPORT_MAX_MEDICATION_DAYS)
      errors.push(`天數「${daysRaw}」需為 1 到 ${IMPORT_MAX_MEDICATION_DAYS} 的整數`);
    return {
      kind,
      line,
      chartNo,
      nationalId,
      errors,
      data:
        errors.length === 0
          ? {
              dispensedOn: dispensedOn!,
              days,
              name: text(get('name'), 100) ?? DEFAULT_IMPORTED_MEDICATION_NAME,
              rxNo: text(get('rxNo'), 50),
              note: text(get('note'), 200),
            }
          : null,
    };
  });
  return { ...result, rows };
}

export type RecordImportRowAction = 'create' | 'skip' | 'error';

export interface RecordImportPreview {
  kind: RecordImportKind;
  headers: string[];
  columns: { column: RecordImportColumn; label: string; header: string | null }[];
  unmapped: string[];
  missingColumns: { column: RecordImportColumn; label: string }[];
  tooManyRows: boolean;
  maxRows: number;
  totals: Record<RecordImportRowAction, number>;
  rows: {
    line: number;
    chartNo: string | null;
    /** 對應到的病患姓名 */
    patientName: string | null;
    /** 這一列的內容摘要（例如「12/15 09:30 陳柏翰」） */
    summary: string;
    action: RecordImportRowAction;
    messages: string[];
  }[];
}

export interface RecordImportResult {
  created: number;
  skipped: number;
  failed: number;
}

export function recordImportColumnLabel(kind: RecordImportKind, column: RecordImportColumn) {
  return (
    (RECORD_IMPORT_COLUMNS[kind] as Record<string, { label: string }>)[column]?.label ?? column
  );
}
