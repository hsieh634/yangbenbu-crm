import { z } from 'zod';
import { patientCreateSchema, type Gender } from './patients';
import { normalizeTaiwanId } from './taiwan-id';

/**
 * HIS 病患名單匯入（CSV）。
 * 多數 HIS 都能匯出 CSV／Excel，但欄位名稱、日期格式（民國或西元）各家不同，
 * 這裡負責把常見寫法轉成統一格式；比對既有病患、寫入資料庫在 API 端進行。
 */
export const IMPORT_LIMITS = {
  maxRows: 2000,
  /** 公開示範站：所有試用者共用資料，每次最多匯入 100 筆 */
  demoMaxRows: 100,
  maxChars: 1_000_000,
} as const;
/** 示範站：試用者匯入的病患與建立的 API 金鑰保留 24 小時 */
export const DEMO_VISITOR_DATA_TTL_HOURS = 24;

export const patientImportRequestSchema = z.object({
  csv: z
    .string()
    .min(1, '檔案是空的')
    .max(IMPORT_LIMITS.maxChars, '檔案太大，請分批匯入（每次最多 2000 筆）'),
  /** 病歷號或身分證字號相同時：true 更新聯絡資料，false 略過 */
  updateExisting: z.boolean().default(false),
});
export type PatientImportRequest = z.input<typeof patientImportRequestSchema>;

/** 可匯入的欄位與常見的欄位名稱（比對時忽略大小寫、空白與底線） */
export const IMPORT_COLUMNS = {
  chartNo: {
    label: '病歷號',
    aliases: ['病歷號', '病歷號碼', '病歷編號', '病歷', 'chartno', 'mrn'],
  },
  name: { label: '姓名', aliases: ['姓名', '病患姓名', '病人姓名', '名字', 'name'] },
  gender: { label: '性別', aliases: ['性別', 'gender', 'sex'] },
  birthDate: {
    label: '生日',
    aliases: [
      '生日',
      '出生日期',
      '出生年月日',
      '生日民國',
      '出生日',
      'birthdate',
      'birthday',
      'dob',
    ],
  },
  phone: {
    label: '電話',
    aliases: [
      '手機',
      '行動電話',
      '手機號碼',
      '電話',
      '聯絡電話',
      '連絡電話',
      '住家電話',
      'mobile',
      'phone',
      'tel',
    ],
  },
  nationalId: {
    label: '身分證字號',
    aliases: [
      '身分證字號',
      '身份證字號',
      '身分證號',
      '身份證號',
      '身分證',
      '身份證',
      '統一證號',
      'id',
      'nationalid',
    ],
  },
  email: { label: 'Email', aliases: ['email', 'e-mail', '電子郵件', '電子信箱', '信箱'] },
  address: {
    label: '地址',
    aliases: ['地址', '住址', '通訊地址', '聯絡地址', '戶籍地址', 'address'],
  },
  allergies: {
    label: '過敏史',
    aliases: ['過敏', '過敏史', '藥物過敏', '過敏藥物', 'allergy', 'allergies'],
  },
  emergencyContactName: { label: '緊急聯絡人', aliases: ['緊急聯絡人', '緊急連絡人', '聯絡人'] },
  emergencyContactPhone: {
    label: '緊急聯絡電話',
    aliases: ['緊急聯絡電話', '緊急連絡電話', '聯絡人電話', '緊急電話'],
  },
} as const;
export type ImportColumn = keyof typeof IMPORT_COLUMNS;
export const REQUIRED_IMPORT_COLUMNS: ImportColumn[] = ['name', 'birthDate', 'phone'];

/** RFC 4180 CSV：支援引號、引號內換行、"" 跳脫、CRLF 與 UTF-8 BOM */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

const normalizeHeader = (h: string) => h.toLowerCase().replace(/[\s_()（）*]/g, '');

/** 依欄位名稱對應到匯入欄位；同一欄位對到多個標題時取別名順序較前者（例如手機優先於電話） */
export function mapImportHeaders<C extends string = ImportColumn>(
  headers: string[],
  columns: Record<C, { aliases: readonly string[] }> = IMPORT_COLUMNS as unknown as Record<
    C,
    { aliases: readonly string[] }
  >,
): {
  mapping: Partial<Record<C, number>>;
  unmapped: string[];
} {
  const mapping: Partial<Record<C, number>> = {};
  const used = new Set<number>();
  for (const [col, spec] of Object.entries(columns) as [C, { aliases: readonly string[] }][]) {
    for (const alias of spec.aliases) {
      const idx = headers.findIndex((h, i) => !used.has(i) && normalizeHeader(h) === alias);
      if (idx >= 0) {
        mapping[col] = idx;
        used.add(idx);
        break;
      }
    }
  }
  const unmapped = headers.filter((h, i) => !used.has(i) && h.trim() !== '');
  return { mapping, unmapped };
}

function validDate(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * 解析生日：西元（1986-03-02、1986/3/2、19860302、1986年3月2日）
 * 與民國（75/03/02、075.03.02、0750302、750302、民國75年3月2日）。
 */
export function parseImportDate(raw: string): string | null {
  const s = raw.trim().replace(/\s/g, '');
  if (!s) return null;
  let m = /^(?:民國)?(\d{1,4})年(\d{1,2})月(\d{1,2})日?$/.exec(s);
  if (m) {
    const y = Number(m[1]);
    return validDate(y >= 1900 ? y : y + 1911, Number(m[2]), Number(m[3]));
  }
  m = /^(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) {
    const y = Number(m[1]);
    return validDate(m[1]!.length === 4 ? y : y + 1911, Number(m[2]), Number(m[3]));
  }
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m && Number(m[1]) >= 1900) return validDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{2,3})(\d{2})(\d{2})$/.exec(s);
  if (m) return validDate(Number(m[1]) + 1911, Number(m[2]), Number(m[3]));
  return null;
}

/** 性別：男／女文字、M／F、1／2；未填時由身分證第 2 碼判斷 */
export function parseImportGender(raw: string, nationalId?: string | null): Gender | null {
  const s = raw.trim().toUpperCase();
  if (['男', 'M', 'MALE', '1', '男性'].includes(s)) return 'MALE';
  if (['女', 'F', 'FEMALE', '2', '女性'].includes(s)) return 'FEMALE';
  if (['其他', 'O', 'OTHER', '不詳'].includes(s)) return 'OTHER';
  if (s === '' && nationalId) {
    const d = normalizeTaiwanId(nationalId)[1];
    if (d === '1' || d === '8') return 'MALE';
    if (d === '2' || d === '9') return 'FEMALE';
  }
  return null;
}

export interface ParsedImportRow {
  /** CSV 的列號（含標題列，方便對照 Excel） */
  line: number;
  name: string;
  chartNo: string | null;
  /** 驗證通過的資料（已正規化） */
  input: z.output<typeof patientCreateSchema> | null;
  errors: string[];
}

export interface ParsedImport {
  mapping: Partial<Record<ImportColumn, number>>;
  headers: string[];
  unmapped: string[];
  missingColumns: ImportColumn[];
  rows: ParsedImportRow[];
}

/** 把 CSV 轉成病患資料並逐列驗證（同一份檔案內重複的病歷號／身分證也會標示） */
export function parsePatientImport(
  text: string,
  maxRows: number = IMPORT_LIMITS.maxRows,
): ParsedImport {
  const [headerRow = [], ...body] = parseCsv(text);
  const headers = headerRow.map((h) => h.trim());
  const { mapping, unmapped } = mapImportHeaders(headers);
  const missingColumns = REQUIRED_IMPORT_COLUMNS.filter((c) => mapping[c] === undefined);
  if (missingColumns.length > 0 || body.length > maxRows) {
    return { mapping, headers, unmapped, missingColumns, rows: [] };
  }
  const seenChart = new Map<string, number>();
  const seenId = new Map<string, number>();
  const rows = body.map((cells, i): ParsedImportRow => {
    const line = i + 2;
    const get = (c: ImportColumn) => {
      const idx = mapping[c];
      return idx === undefined ? '' : (cells[idx] ?? '').trim();
    };
    const errors: string[] = [];
    const nationalId = get('nationalId');
    const birthRaw = get('birthDate');
    const birthDate = parseImportDate(birthRaw);
    if (birthRaw && !birthDate) errors.push(`生日「${birthRaw}」無法辨識`);
    const genderRaw = get('gender');
    const gender = parseImportGender(genderRaw, nationalId);
    if (!gender) errors.push(genderRaw ? `性別「${genderRaw}」無法辨識` : '缺少性別');

    const candidate = {
      chartNo: get('chartNo'),
      name: get('name'),
      gender: gender ?? undefined,
      birthDate: birthDate ?? birthRaw,
      phone: get('phone'),
      email: get('email'),
      address: get('address'),
      nationalId,
      allergies: get('allergies'),
      emergencyContactName: get('emergencyContactName'),
      emergencyContactPhone: get('emergencyContactPhone'),
      source: 'HIS 匯入',
    };
    const parsed = patientCreateSchema.safeParse(candidate);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as ImportColumn | undefined;
        if (key === 'gender' && !gender) continue;
        if (key === 'birthDate' && birthRaw && !birthDate) continue;
        const label = key && key in IMPORT_COLUMNS ? IMPORT_COLUMNS[key].label : String(key ?? '');
        errors.push(
          issue.message.startsWith('Invalid') || issue.message.startsWith('Too')
            ? `${label}格式不正確`
            : issue.message.includes(label)
              ? issue.message
              : `${label}：${issue.message}`,
        );
      }
    }
    const chartNo = parsed.success ? (parsed.data.chartNo ?? null) : candidate.chartNo || null;
    const id = parsed.success ? (parsed.data.nationalId ?? null) : null;
    if (chartNo) {
      const prev = seenChart.get(chartNo.toUpperCase());
      if (prev) errors.push(`病歷號與第 ${prev} 列重複`);
      else seenChart.set(chartNo.toUpperCase(), line);
    }
    if (id) {
      const prev = seenId.get(id);
      if (prev) errors.push(`身分證字號與第 ${prev} 列重複`);
      else seenId.set(id, line);
    }
    return {
      line,
      name: candidate.name,
      chartNo,
      input: errors.length === 0 && parsed.success ? parsed.data : null,
      errors,
    };
  });
  return { mapping, headers, unmapped, missingColumns, rows };
}

export type ImportRowAction = 'create' | 'update' | 'skip' | 'error';

export interface PatientImportPreview {
  headers: string[];
  /** 每個匯入欄位對應到 CSV 的哪一欄（標題文字） */
  columns: { column: ImportColumn; label: string; header: string | null }[];
  unmapped: string[];
  missingColumns: { column: ImportColumn; label: string }[];
  tooManyRows: boolean;
  /** 本次可匯入的上限（示範站較少） */
  maxRows: number;
  totals: Record<ImportRowAction, number>;
  rows: {
    line: number;
    name: string;
    chartNo: string | null;
    action: ImportRowAction;
    /** 比對到的既有病患（更新或略過時） */
    matchedChartNo: string | null;
    messages: string[];
  }[];
}

export interface PatientImportResult {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}
