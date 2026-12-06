import { addDays, diffDays, type FollowUpNode } from '@yangbenbu/shared';
import type { TenantTx } from './tenant';

/**
 * 追蹤任務的自動產生規則。API、Worker、示範資料產生器共用，規則只寫一次。
 * 所有函式都在呼叫端的租戶交易內執行（受 RLS 限制）。
 */

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** 調理方案啟用：依追蹤節點建立任務（到期日 = 開始日 + 天數） */
export async function createCarePlanTasks(
  tx: TenantTx,
  plan: { id: string; patientId: string; startDate: Date },
  nodes: FollowUpNode[],
  assigneeId: string | null,
  actorId: string | null,
): Promise<number> {
  if (!nodes.length) return 0;
  const start = iso(plan.startDate);
  await tx.followUpTask.createMany({
    data: nodes.map((n) => ({
      patientId: plan.patientId,
      carePlanId: plan.id,
      title: n.title,
      dueDate: day(addDays(start, n.dayOffset)),
      channel: n.channel,
      source: 'CARE_PLAN' as const,
      assigneeId,
      createdById: actorId,
    })),
  });
  return nodes.length;
}

/**
 * 就診完成：病患若有執行中、且設定了「就診後 N 天關懷」的調理方案，建立關懷任務。
 * 同一次就診只會建立一次。
 */
export async function createAfterVisitTask(
  tx: TenantTx,
  visit: { id: string; patientId: string; visitDate: Date },
  actorId: string | null,
): Promise<string | null> {
  const visitDay = iso(visit.visitDate);
  const plan = await tx.carePlan.findFirst({
    where: {
      patientId: visit.patientId,
      status: 'ACTIVE',
      afterVisitDays: { not: null },
      startDate: { lte: visit.visitDate },
      endDate: { gte: visit.visitDate },
    },
    orderBy: { activatedAt: 'desc' },
  });
  if (!plan?.afterVisitDays) return null;
  if (await tx.followUpTask.findFirst({ where: { visitId: visit.id, source: 'VISIT' } }))
    return null;
  const task = await tx.followUpTask.create({
    data: {
      patientId: visit.patientId,
      carePlanId: plan.id,
      visitId: visit.id,
      title: `就診後第 ${plan.afterVisitDays} 天關懷`,
      dueDate: day(addDays(visitDay, plan.afterVisitDays)),
      channel: 'PHONE',
      source: 'VISIT',
      assigneeId: plan.assigneeId,
      createdById: actorId,
    },
  });
  return task.id;
}

/**
 * 療程即將用完或到期（剩 1 堂，或 30 天內到期）：建立續購提醒。
 * 每個療程同時只會有一筆待處理的提醒（資料庫部分唯一索引保證，重複執行也不會重複建立）。
 */
export async function createPackageReminders(tx: TenantTx, today: string): Promise<number> {
  const soon = day(addDays(today, 30));
  const packages = await tx.patientPackage.findMany({
    where: { expiresOn: { gte: day(today) } },
    include: { usages: { select: { quantity: true } } },
  });
  const open = new Set(
    (
      await tx.followUpTask.findMany({
        where: { source: 'PACKAGE', status: 'OPEN', packageId: { not: null } },
        select: { packageId: true },
      })
    ).map((t) => t.packageId),
  );
  let created = 0;
  for (const p of packages) {
    if (open.has(p.id)) continue;
    const remaining = p.totalSessions - p.usages.reduce((s, u) => s + u.quantity, 0);
    if (remaining <= 0) continue;
    const expiring = p.expiresOn <= soon;
    if (remaining > 1 && !expiring) continue;
    const reason =
      remaining <= 1 ? `剩 ${remaining} 堂` : `${diffDays(today, iso(p.expiresOn))} 天後到期`;
    await tx.followUpTask.create({
      data: {
        patientId: p.patientId,
        packageId: p.id,
        title: `療程「${p.name}」${reason}，詢問續購或安排回診`,
        dueDate: day(today),
        channel: 'PHONE',
        source: 'PACKAGE',
      },
    });
    created++;
  }
  return created;
}
