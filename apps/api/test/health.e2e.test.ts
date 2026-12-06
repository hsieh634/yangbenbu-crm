import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createPackageReminders, withTenant } from '@yangbenbu/db';
import { addDays, CONSTITUTION_QUESTIONNAIRE, type Answers } from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let doctor: Caller;
let frontDesk: Caller;
let health: Caller;
let patients: string[];
let today: string;
let healthStaffId: string;
let templates: { id: string; code: string; isBuiltIn: boolean }[];

const tpl = (code: string) => templates.find((t) => t.code === code)!.id;

/** 氣虛質題目填「經常」、其他填「沒有」 */
function qiDeficiencyAnswers(): Answers {
  const a: Answers = {};
  for (const q of CONSTITUTION_QUESTIONNAIRE.questions)
    a[q.id] = q.dimension === 'qi_deficiency' ? 4 : 1;
  return a;
}

beforeAll(async () => {
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  admin = as(app, await login(app, ACCOUNTS.admin));
  doctor = as(app, await login(app, ACCOUNTS.doctor));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  health = as(app, await login(app, ACCOUNTS.health));
  // 使用列表後段的病患，避免和其他測試檔的病患重疊
  patients = (await frontDesk('GET', '/patients?pageSize=20&page=3')).body.items.map(
    (p: { id: string }) => p.id,
  );
  today = (await frontDesk('GET', '/clinic/config')).body.clinic.today;
  healthStaffId = (await db.staff.findUniqueOrThrow({ where: { email: ACCOUNTS.health } })).id;
  templates = (await frontDesk('GET', '/questionnaire-templates')).body;
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe('問卷：現場平板填寫', () => {
  let responseId: string;

  it('內建兩份範本', () => {
    expect(templates.map((t) => t.code).sort()).toEqual(['LIFESTYLE', 'TCM_CONSTITUTION']);
    expect(templates.every((t) => t.isBuiltIn)).toBe(true);
  });

  it('櫃檯開啟填寫畫面：只看到遮罩後的姓名', async () => {
    const res = await frontDesk(
      'GET',
      `/patients/${patients[0]}/questionnaire-kiosk?templateId=${tpl('TCM_CONSTITUTION')}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.patient.displayName).toMatch(/○/);
    expect(res.body.template.definition.questions).toHaveLength(36);
    expect(JSON.stringify(res.body)).not.toMatch(/09\d{8}/); // 不含電話
  });

  it('未完成的題目會被擋下，並指出是哪一題', async () => {
    const res = await frontDesk('POST', `/patients/${patients[0]}/questionnaire-responses`, {
      templateId: tpl('TCM_CONSTITUTION'),
      answers: { p1: 3 },
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_ANSWERS');
    expect(res.body.errors.map((e: { path: string }) => e.path)).toContain('q1');
  });

  it('櫃檯送出後只拿到收據，看不到結果', async () => {
    const res = await frontDesk('POST', `/patients/${patients[0]}/questionnaire-responses`, {
      templateId: tpl('TCM_CONSTITUTION'),
      answers: qiDeficiencyAnswers(),
    });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['id', 'submittedAt']);
    responseId = res.body.id;
    expect(
      (await frontDesk('GET', `/patients/${patients[0]}/questionnaire-responses`)).status,
    ).toBe(403);
    expect((await frontDesk('GET', `/questionnaire-responses/${responseId}`)).status).toBe(403);
  });

  it('健康管理師看得到體質判定與答案', async () => {
    const list = await health('GET', `/patients/${patients[0]}/questionnaire-responses`);
    expect(list.body[0].result.summary).toBe('氣虛質');
    const detail = await health('GET', `/questionnaire-responses/${responseId}`);
    expect(detail.body.answers.q1).toBe(4);
    expect(detail.body.definition.questions).toHaveLength(36);
  });

  it('答案在資料庫中為密文，且作答紀錄不能修改', async () => {
    const [row] = await withTenant(
      db,
      yangbenId,
      (tx) =>
        tx.$queryRaw<
          { answers_enc: string }[]
        >`SELECT answers_enc FROM questionnaire_response WHERE id = ${responseId}::uuid`,
    );
    expect(row!.answers_enc).toMatch(/^v1:/);
    await expect(
      withTenant(
        db,
        yangbenId,
        (tx) => tx.$executeRaw`UPDATE questionnaire_response SET summary = 'x'`,
      ),
    ).rejects.toThrow(/append-only/);
  });

  it('別家診所讀不到這份問卷', async () => {
    const other = as(app, await login(app, ACCOUNTS.adminQinghe));
    expect((await other('GET', `/questionnaire-responses/${responseId}`)).status).toBe(404);
  });
});

describe('問卷範本管理', () => {
  it('內建範本不能修改；自訂範本修改內容後版本號 +1', async () => {
    const builtIn = templates.find((t) => t.code === 'LIFESTYLE')!;
    const full = (await admin('GET', '/questionnaire-templates')).body.find(
      (t: { id: string }) => t.id === builtIn.id,
    );
    const patch = { code: 'LIFESTYLE', name: '改名', definition: full.definition };
    expect((await admin('PATCH', `/questionnaire-templates/${builtIn.id}`, patch)).body.code).toBe(
      'BUILT_IN_TEMPLATE',
    );

    const created = await admin('POST', '/questionnaire-templates', {
      code: 'LIFESTYLE_V2',
      name: '生活型態（本院版）',
      definition: full.definition,
    });
    expect(created.status).toBe(201);
    expect(created.body.version).toBe(1);
    const changed = {
      ...full.definition,
      questions: full.definition.questions.filter((q: { id: string }) => q.id !== 'notes'),
    };
    const updated = await admin('PATCH', `/questionnaire-templates/${created.body.id}`, {
      code: 'LIFESTYLE_V2',
      name: '生活型態（本院版）',
      definition: changed,
    });
    expect(updated.body.version).toBe(2);
  });

  it('不合法的定義會被拒絕（體質計分只能用量表題）；只有管理者能管理範本', async () => {
    const bad = {
      code: 'BAD',
      name: '錯誤範本',
      definition: {
        questions: [{ id: 'a', text: '題目', type: 'text', dimension: 'x' }],
        scoring: {
          method: 'ccmq',
          dimensions: [
            { key: 'x', label: 'X' },
            { key: 'y', label: 'Y' },
          ],
        },
      },
    };
    expect((await admin('POST', '/questionnaire-templates', bad)).status).toBe(400);
    expect((await health('POST', '/questionnaire-templates', bad)).status).toBe(403);
  });
});

describe('健康數據', () => {
  it('健管師記錄體重與血壓；血壓缺舒張壓會被擋下', async () => {
    const pid = patients[1];
    expect(
      (await health('POST', `/patients/${pid}/observations`, { type: 'WEIGHT', value: 72.4 }))
        .status,
    ).toBe(201);
    const bad = await health('POST', `/patients/${pid}/observations`, {
      type: 'BLOOD_PRESSURE',
      value: 128,
    });
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0].path).toBe('value2');
    expect(
      (
        await health('POST', `/patients/${pid}/observations`, {
          type: 'BLOOD_PRESSURE',
          value: 128,
          value2: 84,
        })
      ).status,
    ).toBe(201);
    const list = await health('GET', `/patients/${pid}/observations`);
    expect(list.body.map((o: { type: string }) => o.type).sort()).toEqual([
      'BLOOD_PRESSURE',
      'WEIGHT',
    ]);
    expect(list.body.find((o: { type: string }) => o.type === 'WEIGHT').value).toBe(72.4);
  });

  it('櫃檯看不到健康數據；管理者只能看不能寫', async () => {
    expect((await frontDesk('GET', `/patients/${patients[1]}/observations`)).status).toBe(403);
    expect((await admin('GET', `/patients/${patients[1]}/observations`)).status).toBe(200);
    expect(
      (await admin('POST', `/patients/${patients[1]}/observations`, { type: 'WEIGHT', value: 70 }))
        .status,
    ).toBe(403);
  });
});

describe('調理方案與追蹤任務', () => {
  let planId: string;
  const pid = () => patients[2]!;

  it('醫師從範本建立草稿，內容由範本帶入', async () => {
    const t = (await doctor('GET', '/care-plan-templates')).body.find(
      (x: { name: string }) => x.name === '失眠調理 8 週',
    );
    const res = await doctor('POST', `/patients/${pid()}/care-plans`, {
      templateId: t.id,
      title: '失眠調理 8 週',
      startDate: today,
      endDate: addDays(today, 55),
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'DRAFT', templateName: '失眠調理 8 週' });
    expect(res.body.content.followUps).toHaveLength(4);
    planId = res.body.id;
  });

  it('健管師只能改飲食與生活建議，其他內容不受影響', async () => {
    const denied = await health('PATCH', `/care-plans/${planId}`, {
      content: { goals: '改掉目標' },
    });
    expect(denied.body.code).toBe('FIELD_FORBIDDEN');
    const ok = await health('PATCH', `/care-plans/${planId}`, {
      content: { lifestyle: ['每天散步 20 分鐘'] },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.content.lifestyle).toEqual(['每天散步 20 分鐘']);
    expect(ok.body.content.goals).toBe('改善入睡困難與夜間易醒，建立規律作息');
    expect(ok.body.content.followUps).toHaveLength(4);
  });

  it('負責人必須是能處理追蹤任務的人；啟用後依追蹤節點產生任務', async () => {
    const doctorId = (await db.staff.findUniqueOrThrow({ where: { email: ACCOUNTS.doctor } })).id;
    expect(
      (await doctor('POST', `/care-plans/${planId}/activate`, { assigneeId: doctorId })).body.code,
    ).toBe('INVALID_ASSIGNEE');
    const res = await doctor('POST', `/care-plans/${planId}/activate`, {
      assigneeId: healthStaffId,
    });
    expect(res.body).toMatchObject({
      status: 'ACTIVE',
      assignee: { name: '吳佩珊' },
      tasks: { total: 4, done: 0 },
    });
    const tasks = (await health('GET', `/follow-ups?view=all&patientId=${pid()}`)).body;
    expect(tasks.map((t: { dueDate: string }) => t.dueDate)).toEqual([
      addDays(today, 3),
      addDays(today, 14),
      addDays(today, 28),
      addDays(today, 55),
    ]);
  });

  it('執行中的方案不能改追蹤節點', async () => {
    const res = await doctor('PATCH', `/care-plans/${planId}`, { content: { followUps: [] } });
    expect(res.body.code).toBe('PLAN_ACTIVE');
  });

  it('就診完成時，自動建立「就診後 3 天關懷」任務', async () => {
    const config = (await frontDesk('GET', '/clinic/config')).body;
    const visit = await frontDesk('POST', '/visits', {
      patientId: pid(),
      doctorId: config.doctors[0].id,
    });
    for (const to of ['WAITING', 'IN_CONSULTATION', 'PENDING_CHECKOUT', 'COMPLETED']) {
      expect(
        (await frontDesk('POST', `/visits/${visit.body.visitId}/transition`, { to })).status,
      ).toBe(200);
    }
    const tasks = (await health('GET', `/follow-ups?view=all&patientId=${pid()}`)).body;
    expect(tasks.find((t: { source: string }) => t.source === 'VISIT')).toMatchObject({
      title: '就診後第 3 天關懷',
      dueDate: addDays(today, 3),
      assignee: { name: '吳佩珊' },
    });
  });

  it('沒聯絡上：任務維持待處理並改期；聯絡上：完成並安排下一次', async () => {
    const [task] = (await health('GET', `/follow-ups?view=upcoming&patientId=${pid()}`)).body;
    const missed = await health('POST', `/follow-ups/${task.id}/contacts`, {
      channel: 'PHONE',
      outcome: 'NO_ANSWER',
      nextFollowUpDate: addDays(today, 1),
    });
    expect(missed.body.taskStatus).toBe('OPEN');
    const reached = await health('POST', `/follow-ups/${task.id}/contacts`, {
      channel: 'PHONE',
      outcome: 'REACHED',
      note: '入睡時間提前 30 分鐘',
      nextFollowUpDate: addDays(today, 7),
      nextFollowUpTitle: '確認泡腳習慣',
    });
    expect(reached.body).toMatchObject({ taskStatus: 'DONE' });
    expect(reached.body.nextTaskId).toBeTruthy();
    const done = (await health('GET', `/follow-ups?view=done&patientId=${pid()}`)).body[0];
    expect(done.contacts.map((c: { outcome: string }) => c.outcome)).toEqual([
      'REACHED',
      'NO_ANSWER',
    ]);
    expect(done.contacts[0].note).toBe('入睡時間提前 30 分鐘');

    const [row] = await withTenant(
      db,
      yangbenId,
      (tx) =>
        tx.$queryRaw<
          { note_enc: string }[]
        >`SELECT note_enc FROM care_contact WHERE note_enc IS NOT NULL LIMIT 1`,
    );
    expect(row!.note_enc).toMatch(/^v1:/);
    expect(
      (
        await health('POST', `/follow-ups/${task.id}/contacts`, {
          channel: 'PHONE',
          outcome: 'REACHED',
        })
      ).body.code,
    ).toBe('TASK_CLOSED');
  });

  it('櫃檯看不到追蹤任務；醫師可以看但不能處理', async () => {
    expect((await frontDesk('GET', '/follow-ups')).status).toBe(403);
    expect((await doctor('GET', '/follow-ups')).status).toBe(200);
    const [task] = (await doctor('GET', `/follow-ups?view=all&patientId=${pid()}`)).body;
    expect((await doctor('POST', `/follow-ups/${task.id}/skip`, { reason: 'x' })).status).toBe(403);
  });

  it('中止方案：未完成的任務改為略過', async () => {
    const res = await doctor('POST', `/care-plans/${planId}/close`, {
      status: 'REVOKED',
      reason: '病患改至他院',
    });
    expect(res.body.status).toBe('REVOKED');
    const open = (await health('GET', `/follow-ups?view=all&patientId=${pid()}`)).body.filter(
      (t: { status: string; carePlan: { id: string } | null }) =>
        t.status === 'OPEN' && t.carePlan?.id === planId,
    );
    expect(open).toEqual([]);
  });
});

describe('療程到期提醒', () => {
  it('剩 1 堂的療程建立提醒；重複執行不會重複建立', async () => {
    const pid = patients[3]!;
    const plan = (await frontDesk('GET', '/clinic/config')).body.packagePlans.find(
      (p: { name: string }) => p.name.startsWith('拔罐'),
    );
    const pkg = await frontDesk('POST', `/patients/${pid}/packages`, { planId: plan.id });
    for (let i = 0; i < 4; i++) {
      await frontDesk(
        'POST',
        `/packages/${pkg.body.id}/usages`,
        { reason: '使用' },
        { 'idempotency-key': `remind-${pkg.body.id}-${i}` },
      );
    }
    const first = await withTenant(db, yangbenId, (tx) => createPackageReminders(tx, today));
    const second = await withTenant(db, yangbenId, (tx) => createPackageReminders(tx, today));
    expect(first).toBeGreaterThanOrEqual(1);
    expect(second).toBe(0);
    const tasks = (await health('GET', `/follow-ups?view=today&patientId=${pid}`)).body;
    expect(tasks[0]).toMatchObject({
      source: 'PACKAGE',
      title: '療程「拔罐 5 堂」剩 1 堂，詢問續購或安排回診',
    });
  });
});

describe('報表', () => {
  const range = () => `from=${addDays(today, -30)}&to=${today}`;

  it('管理者可以看全部報表', async () => {
    for (const type of ['operations', 'packages', 'retention', 'follow-ups']) {
      const res = await admin('GET', `/reports/${type}?${range()}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ type, scope: 'clinic' });
      expect(res.body.summary.length).toBeGreaterThan(0);
    }
  });

  it('醫師只能看本人的營運報表；健管師只能看追蹤報表', async () => {
    expect((await doctor('GET', `/reports/operations?${range()}`)).body.scope).toBe('self');
    expect((await doctor('GET', `/reports/packages?${range()}`)).status).toBe(403);
    expect((await health('GET', `/reports/follow-ups?${range()}`)).status).toBe(200);
    expect((await health('GET', `/reports/operations?${range()}`)).status).toBe(403);
    expect((await frontDesk('GET', `/reports/operations?${range()}`)).status).toBe(403);
    expect((await doctor('GET', '/reports')).body.types).toEqual(['operations']);
  });

  it('匯出 CSV（含 BOM，Excel 可直接開啟），並寫入稽核紀錄', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/reports/packages?${range()}&format=csv`,
      headers: { cookie: await login(app, ACCOUNTS.admin) },
    });
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="yangbenbu-packages-/);
    expect(res.body.charCodeAt(0)).toBe(0xfeff);
    expect(res.body).toContain('"療程","售出","營收"');
    const log = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({ where: { action: 'report.export' }, orderBy: { createdAt: 'desc' } }),
    );
    expect(log?.metadata).toMatchObject({ type: 'packages' });
  });
});

describe('追蹤負責人清單', () => {
  it('醫師開立方案時可以取得負責人清單（只有姓名）；櫃檯不行', async () => {
    const res = await doctor('GET', '/staff/assignees');
    expect(res.body.map((s: { name: string }) => s.name).sort()).toEqual(['吳佩珊', '林雅文']);
    expect(Object.keys(res.body[0]).sort()).toEqual(['id', 'name']);
    expect((await frontDesk('GET', '/staff/assignees')).status).toBe(403);
  });
});
