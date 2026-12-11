import { demoTick } from './demo-tick';
import { lineDispatch } from './line-dispatch';
import { lineReminders } from './line-reminders';
import { noShow } from './no-show';
import { packageReminders } from './package-reminders';
import { securityNotify } from './security-notify';
import { securityScan } from './security-scan';
import { sessionCleanup } from './session-cleanup';
import type { JobDefinition } from './types';

/**
 * 所有背景工作。報表目前即時計算；資料量大時可改為夜間彙總。
 */
export const JOBS: JobDefinition[] = [
  sessionCleanup,
  noShow,
  packageReminders,
  lineReminders,
  lineDispatch,
  demoTick,
  securityScan,
  securityNotify,
];
