import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_QUESTIONNAIRES,
  CONSTITUTION_QUESTIONNAIRE,
  LIFESTYLE_QUESTIONNAIRE,
  maskName,
  questionnaireDefinitionSchema,
  scoreQuestionnaire,
  validateAnswers,
  type Answers,
} from '../src/questionnaires';

/** 每題都填同一個分數；平和質的反向題另外處理 */
function constitutionAnswers(byDimension: Record<string, number>, fallback = 1): Answers {
  const answers: Answers = {};
  for (const q of CONSTITUTION_QUESTIONNAIRE.questions) {
    answers[q.id] = byDimension[q.dimension!] ?? fallback;
  }
  return answers;
}

describe('內建範本', () => {
  it('定義通過 schema 驗證', () => {
    for (const t of BUILT_IN_QUESTIONNAIRES) {
      expect(questionnaireDefinitionSchema.safeParse(t.definition).success).toBe(true);
    }
  });

  it('體質問卷：九種體質各 4 題', () => {
    const counts = new Map<string, number>();
    for (const q of CONSTITUTION_QUESTIONNAIRE.questions)
      counts.set(q.dimension!, (counts.get(q.dimension!) ?? 0) + 1);
    expect(counts.size).toBe(9);
    expect([...counts.values()].every((n) => n === 4)).toBe(true);
  });
});

describe('中醫體質判定（CCMQ 計分）', () => {
  it('轉化分：全部「沒有」為 0 分，全部「總是」為 100 分', () => {
    const none = scoreQuestionnaire(CONSTITUTION_QUESTIONNAIRE, constitutionAnswers({}, 1));
    const always = scoreQuestionnaire(CONSTITUTION_QUESTIONNAIRE, constitutionAnswers({}, 5));
    expect(none.dimensions.find((d) => d.key === 'qi_deficiency')!.score).toBe(0);
    expect(always.dimensions.find((d) => d.key === 'qi_deficiency')!.score).toBe(100);
  });

  it('平和質：反向題換算，精力充沛且無其他偏頗 → 判定為平和質', () => {
    // 平和質題目：p1、p4 正向填 5；p2、p3 反向填 1（不易疲乏、聲音不弱）→ 滿分
    const answers = constitutionAnswers({}, 1);
    Object.assign(answers, { p1: 5, p2: 1, p3: 1, p4: 5 });
    const r = scoreQuestionnaire(CONSTITUTION_QUESTIONNAIRE, answers);
    expect(r.dimensions.find((d) => d.key === 'balanced')).toMatchObject({
      score: 100,
      verdict: 'YES',
    });
    expect(r.summary).toBe('平和質');
  });

  it('偏頗體質門檻：≥40 是、30–39 傾向是、<30 否', () => {
    // 4 題：原始分 11 → (11-4)/16*100 = 43.75；原始分 9 → 31.25；原始分 8 → 25
    const answers = constitutionAnswers({}, 1);
    Object.assign(answers, { q1: 3, q2: 3, q3: 3, q4: 2 }); // 氣虛 11
    Object.assign(answers, { y1: 3, y2: 2, y3: 2, y4: 2 }); // 陽虛 9
    Object.assign(answers, { n1: 2, n2: 2, n3: 2, n4: 2 }); // 陰虛 8
    const r = scoreQuestionnaire(CONSTITUTION_QUESTIONNAIRE, answers);
    const by = (k: string) => r.dimensions.find((d) => d.key === k)!;
    expect(by('qi_deficiency')).toMatchObject({ score: 43.8, verdict: 'YES' });
    expect(by('yang_deficiency')).toMatchObject({ score: 31.3, verdict: 'TENDENCY' });
    expect(by('yin_deficiency')).toMatchObject({ score: 25, verdict: 'NO' });
    expect(r.summary).toBe('氣虛質；陽虛質傾向');
  });

  it('平和質分數高但有偏頗體質 ≥30 → 平和質判定為否', () => {
    const answers = constitutionAnswers({}, 1);
    Object.assign(answers, { p1: 5, p2: 1, p3: 1, p4: 5, g1: 3, g2: 3, g3: 2, g4: 2 });
    const r = scoreQuestionnaire(CONSTITUTION_QUESTIONNAIRE, answers);
    expect(r.dimensions.find((d) => d.key === 'balanced')!.verdict).toBe('BASICALLY_YES');
    expect(r.summary).toBe('基本是平和質，有氣鬱質傾向');
  });
});

describe('生活型態問卷（百分比計分）', () => {
  it('各面向依題目滿分換算為 0–100', () => {
    const answers: Answers = {
      sleep_hours: 7.5, // 3/3
      bedtime: 'after_1', // 0/3
      sleep_onset: 1, // 反向：4/4
      sleep_wake: 5, // 反向：0/4
      late_snack: '0',
      diet_habits: ['cold_drink', 'fried'], // 4-2 = 2/4
      water: 'gt2000',
      regular_meals: 5,
      exercise_days: '0',
      sitting: 'yes',
      stress_freq: 5,
      irritable: 5,
      relax: 1,
    };
    const r = scoreQuestionnaire(LIFESTYLE_QUESTIONNAIRE, answers);
    const by = (k: string) => r.dimensions.find((d) => d.key === k)!;
    expect(by('sleep').score).toBe(50); // 7/14
    expect(by('diet').score).toBe(86); // 12/14
    expect(by('exercise')).toMatchObject({ score: 0, band: '需改善' });
    expect(by('stress').score).toBe(0);
    expect(r.summary).toBe('需改善：睡眠、運動、壓力');
  });
});

describe('作答驗證', () => {
  it('必填、選項不存在、量表範圍都會被擋下，未知題目被忽略', () => {
    const { answers, issues } = validateAnswers(LIFESTYLE_QUESTIONNAIRE, {
      sleep_hours: 30,
      bedtime: 'noon',
      sleep_onset: 9,
      hacker: 'x',
    });
    const ids = issues.map((i) => i.questionId);
    expect(ids).toEqual(
      expect.arrayContaining(['sleep_hours', 'bedtime', 'sleep_onset', 'late_snack']),
    );
    expect(answers).not.toHaveProperty('hacker');
  });

  it('範本定義：題目代碼重複或面向未定義會被拒絕', () => {
    const bad = {
      ...LIFESTYLE_QUESTIONNAIRE,
      questions: [
        ...LIFESTYLE_QUESTIONNAIRE.questions,
        { ...LIFESTYLE_QUESTIONNAIRE.questions[0]!, dimension: 'unknown' },
      ],
    };
    const r = questionnaireDefinitionSchema.safeParse(bad);
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.message).join()).toMatch(/重複/);
  });
});

it('平板上的姓名遮罩', () => {
  expect(maskName('王柏宇')).toBe('王○宇');
  expect(maskName('歐陽美玲')).toBe('歐○○玲');
  expect(maskName('林')).toBe('林');
});
