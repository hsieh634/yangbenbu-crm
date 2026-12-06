import { z } from 'zod';
import { uuidSchema, type StaffRef } from './schemas';

/**
 * 問卷引擎：範本以 JSON 定義（題目 + 計分規則），前後端共用同一份型別與計分函式。
 *
 * 題型：single（單選）、multi（多選）、scale（量表）、number（數字）、text（文字）
 * 計分：
 *   - ccmq：中醫體質分類判定（轉化分 =（原始分 − 題數）÷（題數 × 4）× 100，
 *     偏頗體質 ≥40「是」、30–39「傾向是」；平和質 ≥60 且其他皆 <30「是」、皆 <40「基本是」）
 *   - percent：各面向得分 ÷ 滿分 × 100（越高越好），例如生活型態問卷
 *   - none：只收集答案
 */

export const QUESTION_TYPES = ['single', 'multi', 'scale', 'number', 'text'] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

const optionSchema = z.object({
  value: z.string().min(1).max(40),
  label: z.string().min(1).max(100),
  score: z.number().default(0),
});

const baseQuestion = {
  id: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/, '題目代碼只能包含小寫英數字與底線，且以英文字母開頭'),
  text: z.string().trim().min(1, '請輸入題目').max(300),
  help: z.string().max(300).optional(),
  required: z.boolean().default(true),
  /** 計入哪個面向（體質、睡眠……）；不計分的題目留空 */
  dimension: z.string().max(40).optional(),
};

export const questionSchema = z.discriminatedUnion('type', [
  z.object({
    ...baseQuestion,
    type: z.literal('single'),
    options: z.array(optionSchema).min(2).max(12),
  }),
  z.object({
    ...baseQuestion,
    type: z.literal('multi'),
    options: z.array(optionSchema).min(2).max(12),
    /** 多選題得分 = 限制在 [min, max] 的（base + 已選選項分數總和） */
    scoreRange: z.object({ base: z.number(), min: z.number(), max: z.number() }).optional(),
  }),
  z.object({
    ...baseQuestion,
    type: z.literal('scale'),
    min: z.number().int().default(1),
    max: z.number().int().default(5),
    labels: z.array(z.string().max(20)).optional(),
    /** 反向計分：分數越高代表越不好（或對平和質而言越不平和） */
    reverse: z.boolean().default(false),
  }),
  z.object({
    ...baseQuestion,
    type: z.literal('number'),
    unit: z.string().max(10).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    /** 數值對應分數的區間（含下界、不含上界） */
    bands: z
      .array(
        z.object({ from: z.number().optional(), to: z.number().optional(), score: z.number() }),
      )
      .optional(),
  }),
  z.object({
    ...baseQuestion,
    type: z.literal('text'),
    maxLength: z.number().int().max(2000).default(500),
  }),
]);
export type Question = z.infer<typeof questionSchema>;

const dimensionSchema = z.object({
  key: z.string().min(1).max(40),
  label: z.string().min(1).max(40),
  /** ccmq：平和質（判定規則不同） */
  balanced: z.boolean().optional(),
});

export const scoringSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('none') }),
  z.object({ method: z.literal('ccmq'), dimensions: z.array(dimensionSchema).min(2) }),
  z.object({ method: z.literal('percent'), dimensions: z.array(dimensionSchema).min(1) }),
]);
export type Scoring = z.infer<typeof scoringSchema>;

export const questionnaireDefinitionSchema = z
  .object({
    intro: z.string().max(1000).optional(),
    questions: z.array(questionSchema).min(1).max(120),
    scoring: scoringSchema,
  })
  .superRefine((def, ctx) => {
    const ids = new Set<string>();
    for (const [i, q] of def.questions.entries()) {
      if (ids.has(q.id))
        ctx.addIssue({
          code: 'custom',
          path: ['questions', i, 'id'],
          message: `題目代碼 ${q.id} 重複`,
        });
      ids.add(q.id);
    }
    if (def.scoring.method !== 'none') {
      const dims = new Set(def.scoring.dimensions.map((d) => d.key));
      for (const [i, q] of def.questions.entries()) {
        if (q.dimension && !dims.has(q.dimension)) {
          ctx.addIssue({
            code: 'custom',
            path: ['questions', i, 'dimension'],
            message: `面向 ${q.dimension} 未定義`,
          });
        }
        if (def.scoring.method === 'ccmq' && q.dimension && q.type !== 'scale') {
          ctx.addIssue({
            code: 'custom',
            path: ['questions', i, 'type'],
            message: '體質判定只能使用量表題',
          });
        }
      }
    }
  });
export type QuestionnaireDefinition = z.infer<typeof questionnaireDefinitionSchema>;

export type AnswerValue = number | string | string[];
export type Answers = Record<string, AnswerValue>;

// ── 作答驗證 ─────────────────────────────────────────────────────────
export interface AnswerIssue {
  questionId: string;
  message: string;
}

/** 依範本檢查作答：必填、選項存在、數值範圍；回傳只包含範本內題目的乾淨答案 */
export function validateAnswers(
  def: QuestionnaireDefinition,
  raw: Record<string, unknown>,
): { answers: Answers; issues: AnswerIssue[] } {
  const answers: Answers = {};
  const issues: AnswerIssue[] = [];
  for (const q of def.questions) {
    const v = raw[q.id];
    const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
    if (empty) {
      if (q.required) issues.push({ questionId: q.id, message: '此題必填' });
      continue;
    }
    switch (q.type) {
      case 'single':
        if (typeof v !== 'string' || !q.options.some((o) => o.value === v))
          issues.push({ questionId: q.id, message: '選項不存在' });
        else answers[q.id] = v;
        break;
      case 'multi':
        if (
          !Array.isArray(v) ||
          v.some((x) => typeof x !== 'string' || !q.options.some((o) => o.value === x))
        )
          issues.push({ questionId: q.id, message: '選項不存在' });
        else answers[q.id] = [...new Set(v as string[])];
        break;
      case 'scale':
        if (typeof v !== 'number' || !Number.isInteger(v) || v < q.min || v > q.max)
          issues.push({ questionId: q.id, message: `請選擇 ${q.min}–${q.max}` });
        else answers[q.id] = v;
        break;
      case 'number':
        if (
          typeof v !== 'number' ||
          !Number.isFinite(v) ||
          (q.min !== undefined && v < q.min) ||
          (q.max !== undefined && v > q.max)
        )
          issues.push({ questionId: q.id, message: '數值不在合理範圍' });
        else answers[q.id] = v;
        break;
      case 'text':
        if (typeof v !== 'string' || v.length > q.maxLength)
          issues.push({ questionId: q.id, message: '內容過長' });
        else answers[q.id] = v.trim();
        break;
    }
  }
  return { answers, issues };
}

// ── 計分 ─────────────────────────────────────────────────────────────
export type CcmqVerdict = 'YES' | 'TENDENCY' | 'NO' | 'BASICALLY_YES';
export const CCMQ_VERDICT_LABELS: Record<CcmqVerdict, string> = {
  YES: '是',
  BASICALLY_YES: '基本是',
  TENDENCY: '傾向是',
  NO: '否',
};

export interface DimensionScore {
  key: string;
  label: string;
  /** 0–100 */
  score: number;
  verdict?: CcmqVerdict;
  /** percent 計分的等級：良好／普通／需改善 */
  band?: string;
}

export interface ScoreResult {
  method: Scoring['method'];
  dimensions: DimensionScore[];
  /** 一句話結論，例如「氣虛質、陽虛質」或「平和質」 */
  summary: string | null;
}

function questionPoints(
  q: Question,
  v: AnswerValue | undefined,
): { got: number; max: number } | null {
  switch (q.type) {
    case 'scale': {
      const max = q.max - q.min;
      if (typeof v !== 'number') return { got: 0, max };
      return { got: q.reverse ? q.max - v : v - q.min, max };
    }
    case 'single': {
      const max = Math.max(...q.options.map((o) => o.score));
      const opt = q.options.find((o) => o.value === v);
      return { got: opt?.score ?? 0, max };
    }
    case 'multi': {
      const range = q.scoreRange ?? {
        base: 0,
        min: 0,
        max: q.options.reduce((s, o) => s + Math.max(0, o.score), 0),
      };
      const picked = Array.isArray(v) ? v : [];
      const sum = q.options
        .filter((o) => picked.includes(o.value))
        .reduce((s, o) => s + o.score, range.base);
      return {
        got: Math.min(range.max, Math.max(range.min, sum)) - range.min,
        max: range.max - range.min,
      };
    }
    case 'number': {
      if (!q.bands?.length) return null;
      const max = Math.max(...q.bands.map((b) => b.score));
      if (typeof v !== 'number') return { got: 0, max };
      const band = q.bands.find(
        (b) => (b.from === undefined || v >= b.from) && (b.to === undefined || v < b.to),
      );
      return { got: band?.score ?? 0, max };
    }
    case 'text':
      return null;
  }
}

function percentBand(score: number): string {
  return score >= 80 ? '良好' : score >= 60 ? '普通' : '需改善';
}

export function scoreQuestionnaire(def: QuestionnaireDefinition, answers: Answers): ScoreResult {
  const { scoring } = def;
  if (scoring.method === 'none') return { method: 'none', dimensions: [], summary: null };

  const dims = scoring.dimensions.map((d) => {
    let got = 0;
    let max = 0;
    let items = 0;
    let raw = 0;
    for (const q of def.questions) {
      if (q.dimension !== d.key) continue;
      const pts = questionPoints(q, answers[q.id]);
      if (!pts) continue;
      got += pts.got;
      max += pts.max;
      items += 1;
      // ccmq 的原始分 = 各題 1–5 分加總（反向題已換算）
      raw += pts.got + 1;
    }
    const score =
      scoring.method === 'ccmq'
        ? items
          ? Math.round(((raw - items) / (items * 4)) * 1000) / 10
          : 0
        : max
          ? Math.round((got / max) * 100)
          : 0;
    return { ...d, score };
  });

  if (scoring.method === 'percent') {
    const weak = dims.filter((d) => d.score < 60).map((d) => d.label);
    return {
      method: 'percent',
      dimensions: dims.map(({ key, label, score }) => ({
        key,
        label,
        score,
        band: percentBand(score),
      })),
      summary: weak.length ? `需改善：${weak.join('、')}` : '整體良好',
    };
  }

  // ccmq 判定
  const balanced = dims.find((d) => d.balanced);
  const biased = dims.filter((d) => !d.balanced);
  const result: DimensionScore[] = dims.map(({ key, label, score, balanced: isBalanced }) => {
    if (isBalanced) {
      const ok60 = score >= 60;
      const verdict: CcmqVerdict =
        ok60 && biased.every((b) => b.score < 30)
          ? 'YES'
          : ok60 && biased.every((b) => b.score < 40)
            ? 'BASICALLY_YES'
            : 'NO';
      return { key, label, score, verdict };
    }
    const verdict: CcmqVerdict = score >= 40 ? 'YES' : score >= 30 ? 'TENDENCY' : 'NO';
    return { key, label, score, verdict };
  });

  const yes = result.filter(
    (d) => !dims.find((x) => x.key === d.key)?.balanced && d.verdict === 'YES',
  );
  const tendency = result.filter(
    (d) => !dims.find((x) => x.key === d.key)?.balanced && d.verdict === 'TENDENCY',
  );
  const balancedResult = result.find((d) => d.key === balanced?.key);
  let summary: string;
  if (balancedResult && balancedResult.verdict !== 'NO' && yes.length === 0) {
    summary =
      balancedResult.verdict === 'YES' ? balancedResult.label : `基本是${balancedResult.label}`;
    if (tendency.length) summary += `，有${tendency.map((d) => d.label).join('、')}傾向`;
  } else if (yes.length) {
    summary = [...yes]
      .sort((a, b) => b.score - a.score)
      .map((d) => d.label)
      .join('、');
    if (tendency.length) summary += `；${tendency.map((d) => d.label).join('、')}傾向`;
  } else if (tendency.length) {
    summary = `${tendency.map((d) => d.label).join('、')}傾向`;
  } else {
    summary = '無明顯偏頗';
  }
  return { method: 'ccmq', dimensions: result, summary };
}

// ── 內建範本 ─────────────────────────────────────────────────────────
const FREQ = ['沒有', '很少', '有時', '經常', '總是'];
const scale = (id: string, text: string, dimension: string, reverse = false): Question => ({
  id,
  text,
  type: 'scale',
  min: 1,
  max: 5,
  labels: FREQ,
  reverse,
  required: true,
  dimension,
});

/**
 * 中醫體質問卷（示範用簡版，36 題）。
 * 題目參考中華中醫藥學會《中醫體質分類與判定》（ZYYXH/T157-2009）精簡改寫，計分與判定沿用該標準；
 * 正式臨床使用請採用標準全版問卷。
 */
export const CONSTITUTION_QUESTIONNAIRE: QuestionnaireDefinition = {
  intro: '請根據近一年的體驗和感覺，回答以下問題。每題選一個最符合的答案。',
  scoring: {
    method: 'ccmq',
    dimensions: [
      { key: 'balanced', label: '平和質', balanced: true },
      { key: 'qi_deficiency', label: '氣虛質' },
      { key: 'yang_deficiency', label: '陽虛質' },
      { key: 'yin_deficiency', label: '陰虛質' },
      { key: 'phlegm_damp', label: '痰濕質' },
      { key: 'damp_heat', label: '濕熱質' },
      { key: 'blood_stasis', label: '血瘀質' },
      { key: 'qi_stagnation', label: '氣鬱質' },
      { key: 'special', label: '特稟質' },
    ],
  },
  questions: [
    scale('p1', '您精力充沛嗎？', 'balanced'),
    scale('p2', '您容易疲乏嗎？', 'balanced', true),
    scale('p3', '您說話聲音低弱無力嗎？', 'balanced', true),
    scale('p4', '您能適應外界自然和社會環境的變化嗎？', 'balanced'),
    scale('q1', '您容易氣短、接不上氣嗎？', 'qi_deficiency'),
    scale('q2', '您容易心慌嗎？', 'qi_deficiency'),
    scale('q3', '您比別人容易感冒嗎？', 'qi_deficiency'),
    scale('q4', '您活動量稍大就容易出虛汗嗎？', 'qi_deficiency'),
    scale('y1', '您手腳發涼嗎？', 'yang_deficiency'),
    scale('y2', '您胃部、背部或腰膝部怕冷嗎？', 'yang_deficiency'),
    scale('y3', '您吃喝涼的東西會不舒服，或怕吃涼的嗎？', 'yang_deficiency'),
    scale('y4', '您比一般人耐受不了寒冷嗎？', 'yang_deficiency'),
    scale('n1', '您感到手腳心發熱嗎？', 'yin_deficiency'),
    scale('n2', '您口唇比一般人紅，或感到乾燥嗎？', 'yin_deficiency'),
    scale('n3', '您容易便秘或大便乾燥嗎？', 'yin_deficiency'),
    scale('n4', '您感到眼睛乾澀嗎？', 'yin_deficiency'),
    scale('t1', '您感到身體沉重、不輕鬆嗎？', 'phlegm_damp'),
    scale('t2', '您腹部肥滿鬆軟嗎？', 'phlegm_damp'),
    scale('t3', '您嘴裡有黏黏的感覺嗎？', 'phlegm_damp'),
    scale('t4', '您平時痰多，總覺得喉嚨有痰堵著嗎？', 'phlegm_damp'),
    scale('h1', '您臉部或鼻部有油膩感嗎？', 'damp_heat'),
    scale('h2', '您容易長痘痘或瘡癤嗎？', 'damp_heat'),
    scale('h3', '您感到口苦或嘴裡有異味嗎？', 'damp_heat'),
    scale('h4', '您小便時有灼熱感、尿色偏深嗎？', 'damp_heat'),
    scale('b1', '您的皮膚會在不知不覺中出現瘀青嗎？', 'blood_stasis'),
    scale('b2', '您兩頰有細微的紅血絲嗎？', 'blood_stasis'),
    scale('b3', '您身體有固定位置的疼痛嗎？', 'blood_stasis'),
    scale('b4', '您面色晦暗，或容易長斑嗎？', 'blood_stasis'),
    scale('g1', '您感到悶悶不樂、情緒低落嗎？', 'qi_stagnation'),
    scale('g2', '您容易精神緊張、焦慮不安嗎？', 'qi_stagnation'),
    scale('g3', '您多愁善感、情緒容易受影響嗎？', 'qi_stagnation'),
    scale('g4', '您脅肋部或胸部有脹痛感嗎？', 'qi_stagnation'),
    scale('s1', '您沒有感冒時也會打噴嚏嗎？', 'special'),
    scale('s2', '您沒有感冒時也會鼻塞、流鼻水嗎？', 'special'),
    scale('s3', '您容易過敏（藥物、食物、氣味、花粉或換季時）嗎？', 'special'),
    scale('s4', '您的皮膚容易起蕁麻疹嗎？', 'special'),
  ],
};

const opt = (value: string, label: string, score: number) => ({ value, label, score });

/** 生活型態問卷：睡眠、飲食、運動、壓力四個面向，分數越高越好 */
export const LIFESTYLE_QUESTIONNAIRE: QuestionnaireDefinition = {
  intro: '了解您的日常作息，幫助醫師與健康管理師提供更合適的調理建議。',
  scoring: {
    method: 'percent',
    dimensions: [
      { key: 'sleep', label: '睡眠' },
      { key: 'diet', label: '飲食' },
      { key: 'exercise', label: '運動' },
      { key: 'stress', label: '壓力' },
    ],
  },
  questions: [
    {
      id: 'sleep_hours',
      text: '最近一個月，平均每晚睡幾小時？',
      type: 'number',
      unit: '小時',
      min: 0,
      max: 16,
      required: true,
      dimension: 'sleep',
      bands: [
        { to: 5, score: 0 },
        { from: 5, to: 6, score: 1 },
        { from: 6, to: 7, score: 2 },
        { from: 7, to: 9, score: 3 },
        { from: 9, score: 2 },
      ],
    },
    {
      id: 'bedtime',
      text: '通常幾點就寢？',
      type: 'single',
      required: true,
      dimension: 'sleep',
      options: [
        opt('before_23', '23 點以前', 3),
        opt('23_24', '23–24 點', 2),
        opt('0_1', '0–1 點', 1),
        opt('after_1', '1 點以後', 0),
      ],
    },
    { ...scale('sleep_onset', '入睡困難（躺超過 30 分鐘才睡著）', 'sleep', true) },
    { ...scale('sleep_wake', '半夜醒來後很難再睡著', 'sleep', true) },
    {
      id: 'late_snack',
      text: '每週吃宵夜幾次？',
      type: 'single',
      required: true,
      dimension: 'diet',
      options: [
        opt('0', '幾乎不吃', 3),
        opt('1_2', '1–2 次', 2),
        opt('3_4', '3–4 次', 1),
        opt('5', '5 次以上', 0),
      ],
    },
    {
      id: 'diet_habits',
      text: '平常經常吃喝哪些？（可複選）',
      type: 'multi',
      required: false,
      dimension: 'diet',
      scoreRange: { base: 4, min: 0, max: 4 },
      options: [
        opt('cold_drink', '冰飲', -1),
        opt('raw', '生冷食物（沙拉、生魚片）', -1),
        opt('fried', '油炸食物', -1),
        opt('spicy', '辛辣食物', -1),
        opt('sweet', '甜食、含糖飲料', -1),
      ],
    },
    {
      id: 'water',
      text: '每天大約喝多少水？',
      type: 'single',
      required: true,
      dimension: 'diet',
      options: [
        opt('lt1000', '少於 1000 ml', 0),
        opt('1000_1500', '1000–1500 ml', 1),
        opt('1500_2000', '1500–2000 ml', 2),
        opt('gt2000', '2000 ml 以上', 3),
      ],
    },
    { ...scale('regular_meals', '三餐定時定量', 'diet') },
    {
      id: 'exercise_days',
      text: '每週運動（30 分鐘以上）幾天？',
      type: 'single',
      required: true,
      dimension: 'exercise',
      options: [
        opt('0', '幾乎沒有', 0),
        opt('1_2', '1–2 天', 1),
        opt('3_4', '3–4 天', 2),
        opt('5', '5 天以上', 3),
      ],
    },
    {
      id: 'sitting',
      text: '每天久坐是否超過 8 小時？',
      type: 'single',
      required: true,
      dimension: 'exercise',
      options: [opt('yes', '是', 0), opt('no', '否', 2)],
    },
    { ...scale('stress_freq', '最近一個月感到壓力很大', 'stress', true) },
    { ...scale('irritable', '容易煩躁或生氣', 'stress', true) },
    { ...scale('relax', '有讓自己放鬆的方式（散步、嗜好、靜坐……）', 'stress') },
    {
      id: 'notes',
      text: '還有其他想讓醫師知道的生活習慣嗎？',
      type: 'text',
      required: false,
      maxLength: 500,
    },
  ],
};

export const BUILT_IN_QUESTIONNAIRES = [
  {
    code: 'TCM_CONSTITUTION',
    name: '中醫體質問卷（簡版）',
    description: '九種體質判定，36 題，約 5 分鐘。示範用簡版，正式使用請採用標準全版問卷。',
    definition: CONSTITUTION_QUESTIONNAIRE,
  },
  {
    code: 'LIFESTYLE',
    name: '生活型態問卷',
    description: '睡眠、飲食、運動、壓力四個面向，14 題，約 3 分鐘。',
    definition: LIFESTYLE_QUESTIONNAIRE,
  },
] as const;

// ── API 型別 ─────────────────────────────────────────────────────────
export const templateUpsertSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9_]{1,39}$/, '代碼只能包含大寫英數字與底線'),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).nullish(),
  definition: questionnaireDefinitionSchema,
  isActive: z.boolean().default(true),
});
export type TemplateUpsertInput = z.input<typeof templateUpsertSchema>;

export interface QuestionnaireTemplateItem {
  id: string;
  code: string;
  name: string;
  description: string | null;
  version: number;
  isBuiltIn: boolean;
  isActive: boolean;
  questionCount: number;
  scoringMethod: Scoring['method'];
  definition: QuestionnaireDefinition;
}

export const RESPONSE_SOURCES = ['CLINIC_TABLET', 'STAFF', 'LINE'] as const;
export type ResponseSource = (typeof RESPONSE_SOURCES)[number];
export const RESPONSE_SOURCE_LABELS: Record<ResponseSource, string> = {
  CLINIC_TABLET: '現場平板',
  STAFF: '人員代填',
  LINE: 'LINE',
};

export const responseCreateSchema = z.object({
  templateId: uuidSchema,
  answers: z.record(z.string(), z.unknown()),
  source: z.enum(RESPONSE_SOURCES).default('CLINIC_TABLET'),
  visitId: uuidSchema.nullish(),
});
export type ResponseCreateInput = z.input<typeof responseCreateSchema>;

/** 填寫完成的回應：沒有 health:read 的角色（例如櫃檯協助病患在平板填寫）只拿到這些 */
export interface ResponseReceipt {
  id: string;
  submittedAt: string;
}

export interface QuestionnaireResponseItem {
  id: string;
  template: { id: string; code: string; name: string };
  templateVersion: number;
  submittedAt: string;
  source: ResponseSource;
  filledBy: StaffRef | null;
  result: ScoreResult;
}

export interface QuestionnaireResponseDetail extends QuestionnaireResponseItem {
  /** 作答當下的範本內容（範本之後修改也能正確顯示） */
  definition: QuestionnaireDefinition;
  answers: Answers;
}

/** 填寫畫面需要的最少資訊（遮罩姓名，避免平板上顯示太多個資） */
export interface KioskContext {
  patient: { id: string; displayName: string };
  template: { id: string; name: string; definition: QuestionnaireDefinition };
}

/** 王小明 → 王○明；兩個字 → 王○ */
export function maskName(name: string): string {
  const chars = [...name];
  if (chars.length <= 1) return name;
  if (chars.length === 2) return `${chars[0]}○`;
  return `${chars[0]}${'○'.repeat(chars.length - 2)}${chars[chars.length - 1]}`;
}
