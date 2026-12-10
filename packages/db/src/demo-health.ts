/**
 * Phase 2 示範資料：問卷範本與作答、健康數據、調理方案、追蹤任務與關懷紀錄。
 * 由 demo.ts 呼叫；規則與 API 共用（計分用 shared 的 scoreQuestionnaire，任務用 follow-ups.ts）。
 */
import type { Prisma } from '@prisma/client';
import {
  addDays,
  BUILT_IN_QUESTIONNAIRES,
  carePlanContentSchema,
  CONSTITUTION_QUESTIONNAIRE,
  LIFESTYLE_QUESTIONNAIRE,
  scoreQuestionnaire,
  zonedDateTime,
  type Answers,
  type CarePlanContentInput,
  type QuestionnaireDefinition,
} from '@yangbenbu/shared';
import { encryptField } from './field-crypto';
import { createCarePlanTasks } from './follow-ups';
import type { TenantTx } from './tenant';

type Rng = () => number;
const pick = <T>(rng: Rng, arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
const int = (rng: Rng, min: number, max: number) => min + Math.floor(rng() * (max - min + 1));
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

export const CARE_PLAN_TEMPLATES: {
  name: string;
  durationWeeks: number;
  description: string;
  content: CarePlanContentInput;
}[] = [
  {
    name: '失眠調理 8 週',
    durationWeeks: 8,
    description: '入睡困難、夜間易醒、多夢',
    content: {
      goals: '改善入睡困難與夜間易醒，建立規律作息',
      treatment: '每週針灸 1 次，共 8 次；視情況搭配科學中藥',
      dietDo: ['晚餐清淡、七分飽', '可適量食用百合、蓮子'],
      dietAvoid: ['睡前 4 小時避免咖啡與濃茶', '少吃辛辣、油炸'],
      lifestyle: ['每天固定時間起床，假日也一樣', '睡前一小時不使用手機', '每天溫水泡腳 15 分鐘'],
      acupressure: [
        '神門穴：手腕橫紋小指側的凹陷處，睡前按壓 2–3 分鐘',
        '內關穴：手腕橫紋上三指寬、兩條筋之間，按壓至微微痠脹',
      ],
      followUps: [
        { dayOffset: 3, title: '開始調理第 3 天：了解睡眠狀況', channel: 'PHONE' },
        { dayOffset: 14, title: '第 2 週：回顧睡眠紀錄', channel: 'LINE' },
        { dayOffset: 28, title: '第 4 週：中期評估，填寫生活型態問卷', channel: 'IN_PERSON' },
        { dayOffset: 55, title: '第 8 週：結案評估', channel: 'IN_PERSON' },
      ],
      afterVisitDays: 3,
    },
  },
  {
    name: '體重管理 12 週',
    durationWeeks: 12,
    description: '體重控制、代謝調理',
    content: {
      goals: '12 週內體重下降 4–6%，腰圍減少',
      treatment: '每週針灸 1 次；每兩週量測體重、體脂率、腰圍',
      dietDo: ['每餐先吃蔬菜，再吃蛋白質，最後吃澱粉', '每天喝水 2000 ml 以上'],
      dietAvoid: ['含糖飲料', '宵夜'],
      lifestyle: ['每週運動 3 次、每次 30 分鐘以上', '每天步行 7000 步'],
      acupressure: ['足三里：膝蓋外側下方四指寬，飯後按壓 3 分鐘幫助消化'],
      followUps: [
        { dayOffset: 7, title: '第 1 週：飲食調整狀況', channel: 'LINE' },
        { dayOffset: 21, title: '第 3 週：體重與飲食紀錄回顧', channel: 'PHONE' },
        { dayOffset: 42, title: '第 6 週：中期量測', channel: 'IN_PERSON' },
        { dayOffset: 83, title: '第 12 週：結案量測', channel: 'IN_PERSON' },
      ],
      afterVisitDays: null,
    },
  },
  {
    name: '產後調理 6 週',
    durationWeeks: 6,
    description: '產後體力恢復、氣血調理',
    content: {
      goals: '恢復體力、調理氣血',
      treatment: '產後第 2 週起每週回診，搭配科學中藥',
      dietDo: ['溫補飲食（傷口癒合後）', '多喝溫開水'],
      dietAvoid: ['生冷寒涼食物', '冰飲'],
      lifestyle: ['充分休息，避免提重物', '注意保暖'],
      acupressure: ['三陰交：內踝尖上四指寬、脛骨後緣，輕柔按壓（孕期禁用）'],
      followUps: [
        { dayOffset: 7, title: '第 1 週：哺乳與睡眠狀況', channel: 'PHONE' },
        { dayOffset: 21, title: '第 3 週：體力恢復狀況', channel: 'PHONE' },
        { dayOffset: 41, title: '第 6 週：結案評估', channel: 'IN_PERSON' },
      ],
      afterVisitDays: 2,
    },
  },
];

/** 內建問卷範本與調理方案範本（minimal 模式也會建立，測試需要） */
export async function ensureHealthCatalog(tx: TenantTx, clinicId: string) {
  for (const t of BUILT_IN_QUESTIONNAIRES) {
    await tx.questionnaireTemplate.upsert({
      where: { clinicId_code: { clinicId, code: t.code } },
      update: {},
      create: {
        code: t.code,
        name: t.name,
        description: t.description,
        definition: t.definition as unknown as Prisma.InputJsonValue,
        isBuiltIn: true,
      },
    });
  }
  if ((await tx.carePlanTemplate.count()) === 0) {
    await tx.carePlanTemplate.createMany({
      data: CARE_PLAN_TEMPLATES.map((t) => ({
        name: t.name,
        durationWeeks: t.durationWeeks,
        description: t.description,
        content: carePlanContentSchema.parse(t.content) as unknown as Prisma.InputJsonValue,
      })),
    });
  }
}

// ── 作答產生 ─────────────────────────────────────────────────────────
const BIASED = [
  'qi_deficiency',
  'yang_deficiency',
  'yin_deficiency',
  'phlegm_damp',
  'damp_heat',
  'blood_stasis',
  'qi_stagnation',
  'special',
];
/** 標籤 → 較可能的體質（讓示範資料看起來合理） */
const TAG_TENDENCY: Record<string, string[]> = {
  失眠調理: ['yin_deficiency', 'qi_stagnation'],
  體重管理: ['phlegm_damp', 'damp_heat'],
  產後調理: ['qi_deficiency', 'blood_stasis'],
};

function constitutionAnswers(rng: Rng, types: string[], improve = 0): Answers {
  const answers: Answers = {};
  const balanced = types.length === 0;
  for (const q of CONSTITUTION_QUESTIONNAIRE.questions) {
    if (q.type !== 'scale') continue;
    let v: number;
    if (q.dimension === 'balanced') {
      const good = balanced ? int(rng, 4, 5) : int(rng, 2, 3);
      v = q.reverse ? 6 - good : good;
    } else if (types.includes(q.dimension!)) {
      v = Math.max(1, int(rng, 3, 5) - improve);
    } else {
      v = rng() < 0.25 ? 2 : 1;
    }
    answers[q.id] = v;
  }
  return answers;
}

function lifestyleAnswers(rng: Rng, tags: string[]): Answers {
  const poorSleep = tags.includes('失眠調理');
  const weight = tags.includes('體重管理');
  return {
    sleep_hours: poorSleep ? pick(rng, [4.5, 5, 5.5, 6]) : pick(rng, [6, 6.5, 7, 7.5, 8]),
    bedtime: poorSleep ? pick(rng, ['0_1', 'after_1']) : pick(rng, ['before_23', '23_24', '0_1']),
    sleep_onset: poorSleep ? int(rng, 3, 5) : int(rng, 1, 3),
    sleep_wake: poorSleep ? int(rng, 3, 5) : int(rng, 1, 3),
    late_snack: weight ? pick(rng, ['3_4', '5']) : pick(rng, ['0', '1_2']),
    diet_habits: ['cold_drink', 'raw', 'fried', 'spicy', 'sweet'].filter(
      () => rng() < (weight ? 0.6 : 0.3),
    ),
    water: pick(rng, ['lt1000', '1000_1500', '1500_2000', 'gt2000']),
    regular_meals: int(rng, 2, 5),
    exercise_days: weight ? pick(rng, ['0', '1_2']) : pick(rng, ['0', '1_2', '3_4', '5']),
    sitting: pick(rng, ['yes', 'no']),
    stress_freq: int(rng, 2, 5),
    irritable: int(rng, 1, 4),
    relax: int(rng, 2, 5),
  };
}

const CONTACT_NOTES = [
  '病患表示這週入睡時間提前約 30 分鐘',
  '已提醒避免冰飲，病患表示會調整',
  '體重下降 0.8 公斤，持續觀察',
  '睡前改為泡腳後，半夜醒來次數減少',
  '已預約下週回診，無其他不適',
  '病患反映針灸後肩頸緊繃改善',
];

interface HealthCtx {
  healthManagerId: string | null;
  doctorId: string | null;
  frontDeskId: string | null;
}

/** 歷史健康資料：問卷、健康數據、調理方案（含追蹤任務）。已有資料時不重複建立。 */
export async function seedHealthHistory(
  tx: TenantTx,
  ctx: HealthCtx & { tz: string },
  today: string,
  rng: Rng,
) {
  if ((await tx.questionnaireResponse.count()) > 0) return;
  const templates = new Map((await tx.questionnaireTemplate.findMany()).map((t) => [t.code, t]));
  const planTemplates = new Map((await tx.carePlanTemplate.findMany()).map((t) => [t.name, t]));
  const patients = await tx.patient.findMany({
    where: { deletedAt: null },
    select: { id: true, tags: true },
    orderBy: { chartNo: 'asc' },
  });
  const at = (daysAgo: number, minute = 600) =>
    zonedDateTime(addDays(today, -daysAgo), minute + int(rng, 0, 360), ctx.tz);

  const respond = async (
    patientId: string,
    code: string,
    definition: QuestionnaireDefinition,
    answers: Answers,
    when: Date,
  ) => {
    const t = templates.get(code)!;
    const result = scoreQuestionnaire(definition, answers);
    await tx.questionnaireResponse.create({
      data: {
        patientId,
        templateId: t.id,
        templateVersion: t.version,
        definitionSnapshot: t.definition as Prisma.InputJsonValue,
        answersEnc: encryptField(JSON.stringify(answers)),
        result: result as unknown as Prisma.InputJsonValue,
        summary: result.summary,
        source: rng() < 0.8 ? 'CLINIC_TABLET' : 'STAFF',
        filledById: rng() < 0.5 ? ctx.frontDeskId : ctx.healthManagerId,
        submittedAt: when,
      },
    });
  };

  const observations: Prisma.ObservationCreateManyInput[] = [];
  for (const p of patients) {
    // 體質問卷：約六成病患，其中一部分在近期複測（分數改善，可比較前後）
    if (rng() < 0.6) {
      const tendency = p.tags.flatMap((t) => TAG_TENDENCY[t] ?? []);
      const types =
        rng() < 0.2 && !tendency.length
          ? []
          : [
              ...new Set([
                tendency.length ? pick(rng, tendency) : pick(rng, BIASED),
                ...(rng() < 0.4 ? [pick(rng, BIASED)] : []),
              ]),
            ];
      await respond(
        p.id,
        'TCM_CONSTITUTION',
        CONSTITUTION_QUESTIONNAIRE,
        constitutionAnswers(rng, types),
        at(int(rng, 30, 60)),
      );
      if (rng() < 0.45 && types.length) {
        await respond(
          p.id,
          'TCM_CONSTITUTION',
          CONSTITUTION_QUESTIONNAIRE,
          constitutionAnswers(rng, types, 1),
          at(int(rng, 1, 10)),
        );
      }
    }
    if (rng() < 0.4) {
      await respond(
        p.id,
        'LIFESTYLE',
        LIFESTYLE_QUESTIONNAIRE,
        lifestyleAnswers(rng, p.tags),
        at(int(rng, 5, 45)),
      );
    }

    // 健康數據
    if (p.tags.includes('體重管理')) {
      let weight = 68 + rng() * 18;
      let fat = 28 + rng() * 7;
      let waist = 84 + rng() * 14;
      for (let w = 8; w >= 0; w--) {
        const observedAt = at(w * 7 + int(rng, 0, 2), 480);
        observations.push(
          {
            patientId: p.id,
            type: 'WEIGHT',
            value: weight.toFixed(1),
            observedAt,
            source: w % 2 ? 'PATIENT' : 'CLINIC',
          },
          ...(w % 2 === 0
            ? [
                {
                  patientId: p.id,
                  type: 'BODY_FAT' as const,
                  value: fat.toFixed(1),
                  observedAt,
                  source: 'CLINIC' as const,
                },
                {
                  patientId: p.id,
                  type: 'WAIST' as const,
                  value: waist.toFixed(1),
                  observedAt,
                  source: 'CLINIC' as const,
                },
              ]
            : []),
        );
        weight -= 0.2 + rng() * 0.6;
        fat -= 0.1 + rng() * 0.3;
        waist -= rng() * 0.8;
      }
    }
    if (p.tags.includes('失眠調理')) {
      let hours = 4.5 + rng();
      for (let d = 42; d >= 0; d -= int(rng, 2, 3)) {
        observations.push({
          patientId: p.id,
          type: 'SLEEP_HOURS',
          value: (Math.round(Math.min(8, hours + (rng() - 0.5)) * 2) / 2).toFixed(1),
          observedAt: at(d, 420),
          source: 'PATIENT',
        });
        hours += 0.06;
      }
    }
    if (rng() < 0.35) {
      const base = int(rng, 112, 138);
      for (let i = 0; i < int(rng, 2, 4); i++) {
        const sys = base + int(rng, -6, 8);
        observations.push(
          {
            patientId: p.id,
            type: 'BLOOD_PRESSURE',
            value: String(sys),
            value2: String(sys - int(rng, 35, 50)),
            observedAt: at(i * 14 + int(rng, 0, 5)),
            source: 'CLINIC',
          },
          {
            patientId: p.id,
            type: 'HEART_RATE',
            value: String(int(rng, 62, 88)),
            observedAt: at(i * 14),
            source: 'CLINIC',
          },
        );
      }
    }
  }
  if (observations.length) {
    await tx.observation.createMany({
      data: observations.map((o) => ({
        ...o,
        recordedById: o.source === 'CLINIC' ? ctx.healthManagerId : null,
      })),
    });
  }

  // 調理方案：依標籤建立執行中的方案；另有已完成與草稿的示範
  const planFor: Record<string, string> = {
    失眠調理: '失眠調理 8 週',
    體重管理: '體重管理 12 週',
    產後調理: '產後調理 6 週',
  };
  let completedCount = 0;
  let draftCount = 0;
  for (const p of patients) {
    const tag = p.tags.find((t) => planFor[t]);
    // 有對應標籤的病患約一半正在執行調理方案
    let template = tag && rng() < 0.5 ? planTemplates.get(planFor[tag]!) : undefined;
    let status: 'ACTIVE' | 'COMPLETED' | 'DRAFT' = 'ACTIVE';
    if (!template && p.tags.includes('長期調理')) {
      if (completedCount < 3) {
        template = planTemplates.get('失眠調理 8 週');
        status = 'COMPLETED';
        completedCount++;
      } else if (draftCount < 2) {
        template = planTemplates.get('體重管理 12 週');
        status = 'DRAFT';
        draftCount++;
      }
    }
    if (!template) continue;
    const content = carePlanContentSchema.parse(template.content);
    const startOffset =
      status === 'COMPLETED' ? int(rng, 90, 110) : status === 'DRAFT' ? -1 : int(rng, 10, 40);
    const startDate = addDays(today, -startOffset);
    const endDate = addDays(startDate, template.durationWeeks * 7 - 1);
    const plan = await tx.carePlan.create({
      data: {
        patientId: p.id,
        templateId: template.id,
        title: template.name,
        status,
        startDate: day(startDate),
        endDate: day(endDate),
        contentEnc: encryptField(JSON.stringify(content)),
        afterVisitDays: content.afterVisitDays,
        assigneeId: status === 'DRAFT' ? null : ctx.healthManagerId,
        createdById: ctx.doctorId,
        updatedById: ctx.doctorId,
        activatedAt: status === 'DRAFT' ? null : zonedDateTime(startDate, 600, ctx.tz),
        closedAt: status === 'COMPLETED' ? zonedDateTime(endDate, 1000, ctx.tz) : null,
        createdAt: zonedDateTime(addDays(startDate, -1), 600, ctx.tz),
      },
    });
    if (status !== 'DRAFT')
      await createCarePlanTasks(tx, plan, content.followUps, ctx.healthManagerId, null);
  }
}

/**
 * 讓示範站的追蹤清單看起來像有人在處理：到期超過一天、由示範產生器建立且沒人碰過的任務，
 * 大部分記錄為已聯絡（約 8 成），少部分維持逾期。只動示範資料（created_by 為空且沒有關懷紀錄）。
 */
export async function settleDemoTasks(
  tx: TenantTx,
  today: string,
  healthManagerId: string | null,
  rng: Rng,
) {
  const tasks = await tx.followUpTask.findMany({
    where: {
      status: 'OPEN',
      createdById: null,
      dueDate: { lt: day(addDays(today, -1)) },
      contacts: { none: {} },
    },
    select: { id: true, patientId: true, dueDate: true, channel: true },
  });
  for (const t of tasks) {
    const r = rng();
    const when = new Date(t.dueDate.getTime() + (10 + int(rng, 0, 8)) * 3_600_000 - 8 * 3_600_000);
    if (r < 0.8) {
      await tx.careContact.create({
        data: {
          taskId: t.id,
          patientId: t.patientId,
          channel: t.channel,
          outcome: 'REACHED',
          noteEnc: encryptField(pick(rng, CONTACT_NOTES)),
          staffId: healthManagerId,
          contactedAt: when,
        },
      });
      await tx.followUpTask.update({
        where: { id: t.id },
        data: { status: 'DONE', completedAt: when, completedById: healthManagerId },
      });
    } else if (r < 0.9) {
      await tx.careContact.create({
        data: {
          taskId: t.id,
          patientId: t.patientId,
          channel: 'PHONE',
          outcome: 'NO_ANSWER',
          staffId: healthManagerId,
          contactedAt: when,
        },
      });
    }
    // 其餘維持逾期，讓「逾期」清單有內容
  }
}

/**
 * LINE 示範資料：
 * - 示範站「模擬 LINE 登入（已綁定）」對應的 LINE 帳號，綁定到一位資料最完整的病患
 *   （有執行中的調理方案、體質問卷、療程），並給他一份待填的生活型態問卷
 * - 約三成病患已綁定 LINE（推播提醒的對象）
 */
export async function ensureDemoLine(tx: TenantTx, slug: string, lineUserId: string, rng: Rng) {
  if ((await tx.lineBinding.count()) > 0) return;
  // 優先選資料最完整的病患：使用中的調理方案、填過問卷、療程還有剩餘堂數（病患端首頁才有內容）
  const candidates = await tx.patient.findMany({
    where: {
      deletedAt: null,
      carePlans: { some: { status: 'ACTIVE' } },
      responses: { some: {} },
    },
    include: {
      packages: {
        where: { expiresOn: { gt: new Date(Date.now() + 30 * 86_400_000) } },
        include: { usages: { select: { quantity: true } } },
      },
    },
    orderBy: { chartNo: 'asc' },
  });
  const rich =
    candidates.find((c) =>
      c.packages.some((k) => k.totalSessions - k.usages.reduce((n, u) => n + u.quantity, 0) >= 2),
    ) ?? candidates[0];
  const persona =
    rich ??
    (await tx.patient.findFirst({ where: { deletedAt: null }, orderBy: { chartNo: 'asc' } }));
  if (!persona) return;
  await tx.lineBinding.create({
    data: { lineUserId, patientId: persona.id, displayName: '示範病患', consentAt: new Date() },
  });
  const lifestyle = await tx.questionnaireTemplate.findFirst({ where: { code: 'LIFESTYLE' } });
  const pending =
    lifestyle &&
    (await tx.questionnaireInvite.count({
      where: { patientId: persona.id, templateId: lifestyle.id, status: 'PENDING' },
    }));
  if (lifestyle && !pending) {
    await tx.questionnaireInvite.create({
      data: {
        patientId: persona.id,
        templateId: lifestyle.id,
        expiresAt: new Date(Date.now() + 14 * 86_400_000),
      },
    });
  }
  const others = await tx.patient.findMany({
    where: { deletedAt: null, id: { not: persona.id } },
    select: { id: true, chartNo: true },
    orderBy: { chartNo: 'asc' },
  });
  const data = others
    .filter(() => rng() < 0.3)
    .map((p) => ({
      lineUserId: `Udemo-${slug}-${p.chartNo}`,
      patientId: p.id,
      consentAt: new Date(),
    }));
  if (data.length) await tx.lineBinding.createMany({ data });
}

/**
 * 示範病患（LINE 模擬登入的帳號）最多只保留 1 筆系統產生的未來預約，
 * 讓試用者一定能體驗線上預約（線上最多保留 3 筆）。試用者自己預約的不動。
 */
export async function trimDemoPersonaAppointments(tx: TenantTx, lineUserId: string, now: Date) {
  const binding = await tx.lineBinding.findFirst({ where: { lineUserId, unboundAt: null } });
  if (!binding) return;
  const future = await tx.appointment.findMany({
    where: {
      patientId: binding.patientId,
      isDemo: true,
      startAt: { gt: now },
      status: { in: ['BOOKED', 'CONFIRMED'] },
    },
    orderBy: { startAt: 'asc' },
    select: { id: true },
  });
  if (future.length > 1) {
    await tx.appointment.deleteMany({ where: { id: { in: future.slice(1).map((a) => a.id) } } });
  }
}
