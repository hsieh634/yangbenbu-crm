import { queueDailyReminders } from '@yangbenbu/db';
import { localDate } from '@yangbenbu/shared';
import { forEachClinic } from './for-each-clinic';
import type { JobDefinition } from './types';

/** 每天傍晚：隔天的預約提醒、可以領藥、療程剩最後 1 堂（只發給已綁定 LINE 的病患） */
export const lineReminders: JobDefinition = {
  name: 'line.daily-reminders',
  cron: '5 18 * * *', // 每天 18:05
  async handler({ prisma, log }) {
    const totals = { appointments: 0, dispenses: 0, packages: 0 };
    const result = await forEachClinic(prisma, async (clinic, tx) => {
      const c = await prisma.clinic.findUniqueOrThrow({ where: { id: clinic.id } });
      const r = await queueDailyReminders(tx, {
        today: localDate(new Date(), c.timezone),
        tz: c.timezone,
        clinicName: c.name,
      });
      totals.appointments += r.appointments;
      totals.dispenses += r.dispenses;
      totals.packages += r.packages;
    });
    log('LINE 每日提醒已排入佇列', { ...totals, failed: result.failed });
  },
};
