import { defaultAppUrl, detectSecurityAlerts } from '@yangbenbu/db';
import { forEachClinic } from './for-each-clinic';
import type { JobDefinition } from './types';

/** 異常存取告警：每 5 分鐘掃描稽核紀錄（大量查看病患、深夜存取、多次權限拒絕、帳號鎖定） */
export const securityScan: JobDefinition = {
  name: 'security.scan',
  cron: '*/5 * * * *',
  async handler({ prisma, log }) {
    let created = 0;
    const timezones = new Map(
      (await prisma.clinic.findMany({ select: { id: true, timezone: true } })).map((c) => [
        c.id,
        c.timezone,
      ]),
    );
    const result = await forEachClinic(prisma, async (clinic, tx) => {
      const r = await detectSecurityAlerts(tx, clinic.id, {
        timezone: timezones.get(clinic.id),
        appUrl: defaultAppUrl(),
      });
      created += r.created;
    });
    if (created || result.failed.length)
      log('異常存取掃描完成', { created, failed: result.failed });
  },
};
