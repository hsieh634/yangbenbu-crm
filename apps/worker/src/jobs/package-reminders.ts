import { createPackageReminders } from '@yangbenbu/db';
import { localDate } from '@yangbenbu/shared';
import { forEachClinic } from './for-each-clinic';
import type { JobDefinition } from './types';

/** 療程剩 1 堂或 30 天內到期：建立續購提醒的追蹤任務（同一療程只會有一筆待處理提醒） */
export const packageReminders: JobDefinition = {
  name: 'packages.expiry-reminder',
  cron: '10 8 * * *', // 每天 08:10，開診前出現在追蹤清單
  async handler({ prisma, log }) {
    let total = 0;
    const result = await forEachClinic(prisma, async (clinic, tx) => {
      const tz =
        (await prisma.clinic.findUnique({ where: { id: clinic.id } }))?.timezone ?? 'Asia/Taipei';
      total += await createPackageReminders(tx, localDate(new Date(), tz));
    });
    log('療程到期提醒完成', { created: total, failed: result.failed });
  },
};
