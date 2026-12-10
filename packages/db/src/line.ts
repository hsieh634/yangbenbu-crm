import type { MessageKind } from '@prisma/client';
import { addDays, localMinuteOfDay, minuteToHHMM, zonedDateTime } from '@yangbenbu/shared';
import { encryptField } from './field-crypto';
import type { TenantTx } from './tenant';

/**
 * LINE 推播佇列。API（發送問卷）、Worker（每日提醒）共用。
 * 只寫入佇列，由 Worker 的 line.dispatch 實際送出（失敗重試、示範模式只記錄）。
 */

export type EnqueueResult =
  { status: 'queued'; id: string } | { status: 'not_bound' } | { status: 'duplicate' };

export async function enqueueLineMessage(
  tx: TenantTx,
  m: {
    patientId: string;
    kind: MessageKind;
    body: string;
    linkPath?: string | null;
    /** 同一則提醒只建立一次（例如 appt:<預約 ID>） */
    dedupeKey?: string | null;
    createdById?: string | null;
  },
): Promise<EnqueueResult> {
  const binding = await tx.lineBinding.findFirst({
    where: { patientId: m.patientId, unboundAt: null, blockedAt: null },
  });
  if (!binding) return { status: 'not_bound' };
  if (m.dedupeKey && (await tx.outboundMessage.findFirst({ where: { dedupeKey: m.dedupeKey } }))) {
    return { status: 'duplicate' };
  }
  const msg = await tx.outboundMessage.create({
    data: {
      patientId: m.patientId,
      lineUserId: binding.lineUserId,
      kind: m.kind,
      bodyEnc: encryptField(m.body),
      linkPath: m.linkPath ?? null,
      dedupeKey: m.dedupeKey ?? null,
      createdById: m.createdById ?? null,
    },
  });
  return { status: 'queued', id: msg.id };
}

const WEEKDAY = '日一二三四五六';
function friendlyDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（週${WEEKDAY[d.getUTCDay()]}）`;
}

/** 稱呼：只用姓氏 + 先生／小姐，訊息內容不放全名 */
export function salutation(name: string, gender: string): string {
  return `${[...name][0] ?? ''}${gender === 'MALE' ? '先生' : gender === 'FEMALE' ? '小姐' : ''}`;
}

/**
 * 每日提醒（隔天的預約、可以領藥、療程快用完）。可重複執行：dedupe key 讓同一則提醒只建立一次。
 * 提醒內容個人化：「明天 09:30 陳柏翰醫師・針灸（第 6/10 堂）」
 */
export async function queueDailyReminders(
  tx: TenantTx,
  opts: { today: string; tz: string; clinicName: string },
): Promise<{ appointments: number; dispenses: number; packages: number }> {
  const tomorrow = addDays(opts.today, 1);
  const from = zonedDateTime(tomorrow, 0, opts.tz);
  const to = zonedDateTime(addDays(tomorrow, 1), 0, opts.tz);
  const bound = await tx.lineBinding.findMany({
    where: { unboundAt: null, blockedAt: null },
    select: { patientId: true },
  });
  const boundIds = bound.map((b) => b.patientId);
  const counts = { appointments: 0, dispenses: 0, packages: 0 };
  if (!boundIds.length) return counts;
  const services = new Map(
    (await tx.service.findMany({ select: { id: true, name: true } })).map((s) => [s.id, s.name]),
  );

  const appointments = await tx.appointment.findMany({
    where: {
      patientId: { in: boundIds },
      startAt: { gte: from, lt: to },
      status: { in: ['BOOKED', 'CONFIRMED'] },
    },
    include: { patient: true, doctor: { select: { name: true } } },
  });
  for (const a of appointments) {
    // 有可抵用療程時附上「第幾堂」
    let packageNote = '';
    if (a.serviceId) {
      const pkg = await tx.patientPackage.findFirst({
        where: {
          patientId: a.patientId,
          serviceId: a.serviceId,
          expiresOn: { gte: new Date(`${tomorrow}T00:00:00Z`) },
        },
        include: { usages: { select: { quantity: true } } },
        orderBy: { expiresOn: 'asc' },
      });
      if (pkg) {
        const used = pkg.usages.reduce((s, u) => s + u.quantity, 0);
        if (used < pkg.totalSessions)
          packageNote = `（${pkg.name}，第 ${used + 1}/${pkg.totalSessions} 堂）`;
      }
    }
    const service = a.serviceId ? services.get(a.serviceId) : null;
    const r = await enqueueLineMessage(tx, {
      patientId: a.patientId,
      kind: 'APPOINTMENT_REMINDER',
      dedupeKey: `appt:${a.id}`,
      linkPath: '/appointments',
      body:
        `${salutation(a.patient.name, a.patient.gender)}您好，提醒您明天 ${friendlyDate(tomorrow)} ` +
        `${minuteToHHMM(localMinuteOfDay(a.startAt, opts.tz))} 有${a.doctor.name}醫師的${service ?? '門診'}預約${packageNote}。` +
        `如需改期請點下方連結，${opts.clinicName}期待您的到來。`,
    });
    if (r.status === 'queued') counts.appointments++;
  }

  // 領藥：每位病患最新一筆有效紀錄，明天起可以再領
  const dispenses = await tx.medicationDispense.findMany({
    where: {
      patientId: { in: boundIds },
      voidedAt: null,
      nextEligibleOn: new Date(`${tomorrow}T00:00:00Z`),
    },
    include: { patient: true },
  });
  for (const d of dispenses) {
    const r = await enqueueLineMessage(tx, {
      patientId: d.patientId,
      kind: 'DISPENSE_REMINDER',
      dedupeKey: `dispense:${d.id}`,
      linkPath: '/appointments',
      body: `${salutation(d.patient.name, d.patient.gender)}您好，您的「${d.name}」明天（${friendlyDate(tomorrow)}）起可以再領取，歡迎預約回診。`,
    });
    if (r.status === 'queued') counts.dispenses++;
  }

  // 療程剩 1 堂：提醒一次
  const packages = await tx.patientPackage.findMany({
    where: { patientId: { in: boundIds }, expiresOn: { gte: new Date(`${opts.today}T00:00:00Z`) } },
    include: { usages: { select: { quantity: true } }, patient: true },
  });
  for (const p of packages) {
    const remaining = p.totalSessions - p.usages.reduce((s, u) => s + u.quantity, 0);
    if (remaining !== 1) continue;
    const r = await enqueueLineMessage(tx, {
      patientId: p.patientId,
      kind: 'PACKAGE_REMINDER',
      dedupeKey: `package-last:${p.id}`,
      linkPath: '/me',
      body: `${salutation(p.patient.name, p.patient.gender)}您好，您的「${p.name}」剩最後 1 堂（${p.expiresOn.toISOString().slice(0, 10)} 到期），下次回診時可以和櫃檯討論後續安排。`,
    });
    if (r.status === 'queued') counts.packages++;
  }
  return counts;
}

/** 訊息中的連結：有 LIFF 時用 https://liff.line.me/<liffId>/<path>，否則用網站網址 */
export function patientLink(
  opts: { liffId: string | null; appUrl: string; clinicSlug: string },
  path: string,
): string {
  return opts.liffId
    ? `https://liff.line.me/${opts.liffId}${path}`
    : `${opts.appUrl.replace(/\/$/, '')}/liff/${opts.clinicSlug}${path}`;
}
