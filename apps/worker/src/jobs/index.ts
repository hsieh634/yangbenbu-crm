import { demoTick } from './demo-tick';
import { noShow } from './no-show';
import { packageReminders } from './package-reminders';
import { sessionCleanup } from './session-cleanup';
import type { JobDefinition } from './types';

/**
 * 所有背景工作。後續階段會加入：
 * - Phase 2 報表目前即時計算；資料量大時改為夜間彙總
 * - Phase 3：預約提醒、領藥提醒、LINE 推播發送（含重試與速率限制）
 */
export const JOBS: JobDefinition[] = [sessionCleanup, noShow, packageReminders, demoTick];
