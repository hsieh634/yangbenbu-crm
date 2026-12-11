import { Body, Controller, Get, HttpException, HttpStatus, Post, Put, Query } from '@nestjs/common';
import {
  decryptField,
  encryptField,
  enqueueAlertNotifications,
  testNotificationContent,
} from '@yangbenbu/db';
import {
  ALERT_TEST_COOLDOWN_SECONDS,
  type AlertNotificationItem,
  type AlertNotifySettings,
  alertNotificationQuerySchema,
  alertNotifySettingsSchema,
  urlHost,
  webhookKind,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { PrismaService } from '../../common/prisma.service';
import { RateLimitService } from '../../common/rate-limit.service';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { env } from '../../config/env';
import { AuditService } from './audit.service';

/**
 * 安全告警通知設定：新告警產生時寄 Email 給管理者，或送到 Slack／Discord／Google Chat／自訂 Webhook。
 * Webhook 網址含金鑰：加密儲存、只寫不讀，API 只回傳主機名稱。
 */
@Controller('security/notify')
export class AlertNotifyController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly rateLimit: RateLimitService,
  ) {}

  private async settingsFor(clinicId: string): Promise<AlertNotifySettings> {
    const c = await this.prisma.clinic.findUniqueOrThrow({ where: { id: clinicId } });
    const url = c.alertWebhookUrlEnc ? decryptField(c.alertWebhookUrlEnc) : null;
    return {
      emails: c.alertEmails,
      webhook: url ? { host: urlHost(url) ?? '', kind: webhookKind(url) } : null,
      emailServerConfigured: !!env().SMTP_URL,
      simulated: env().DEMO_MODE,
    };
  }

  @Get('settings')
  @RequirePermissions('audit:read')
  settings(@CurrentAuth() auth: AuthContext): Promise<AlertNotifySettings> {
    return this.settingsFor(auth.clinicId);
  }

  @Put('settings')
  @RequirePermissions('settings:manage')
  async update(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Body(new ZodPipe(alertNotifySettingsSchema)) body: z.output<typeof alertNotifySettingsSchema>,
  ): Promise<AlertNotifySettings> {
    const before = await this.settingsFor(auth.clinicId);
    const data: { alertEmails: string[]; alertWebhookUrlEnc?: string | null } = {
      alertEmails: body.emails,
    };
    if (body.webhookUrl !== undefined)
      data.alertWebhookUrlEnc = body.webhookUrl ? encryptField(body.webhookUrl) : null;
    await this.prisma.clinic.update({ where: { id: auth.clinicId }, data });
    const after = await this.settingsFor(auth.clinicId);
    await this.prisma.tenant(auth.clinicId, (tx) =>
      this.audit.log(tx, auth, meta, 'settings.alert_notify.update', {
        resourceType: 'Clinic',
        resourceId: auth.clinicId,
        // Webhook 只記錄主機，不記錄網址（含金鑰）
        metadata: {
          emails: { before: before.emails, after: after.emails },
          webhook: { before: before.webhook?.host ?? null, after: after.webhook?.host ?? null },
        },
      }),
    );
    return after;
  }

  /** 依目前設定送一則測試通知（寫入佇列，Worker 一分鐘內送出） */
  @Post('test')
  @RequirePermissions('settings:manage')
  async test(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
  ): Promise<{ queued: number }> {
    const clinic = await this.prisma.clinic.findUniqueOrThrow({ where: { id: auth.clinicId } });
    if (!clinic.alertEmails.length && !clinic.alertWebhookUrlEnc)
      throw new HttpException(
        { code: 'NO_NOTIFY_TARGET', message: '請先設定通知的 Email 或 Webhook' },
        HttpStatus.BAD_REQUEST,
      );
    const rl = this.rateLimit.hit(
      `alert-test:${auth.clinicId}`,
      1,
      ALERT_TEST_COOLDOWN_SECONDS * 1000,
    );
    if (!rl.allowed)
      throw new HttpException(
        { code: 'RATE_LIMITED', message: `測試通知請隔 ${rl.resetSeconds} 秒後再送` },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    const queued = await this.prisma.tenant(auth.clinicId, async (tx) => {
      const n = await enqueueAlertNotifications(
        tx,
        clinic,
        testNotificationContent(clinic, env().PUBLIC_APP_URL.replace(/\/$/, '')),
        null,
      );
      await this.audit.log(tx, auth, meta, 'security_alert.test_notify', {
        resourceType: 'Clinic',
        resourceId: auth.clinicId,
        metadata: { queued: n },
      });
      return n;
    });
    return { queued };
  }

  /** 最近的通知紀錄 */
  @Get('history')
  @RequirePermissions('audit:read')
  async history(
    @CurrentAuth() auth: AuthContext,
    @Query(new ZodPipe(alertNotificationQuerySchema))
    query: z.output<typeof alertNotificationQuerySchema>,
  ): Promise<AlertNotificationItem[]> {
    const rows = await this.prisma.tenant(auth.clinicId, (tx) =>
      tx.alertNotification.findMany({ orderBy: { createdAt: 'desc' }, take: query.limit }),
    );
    return rows.map((r) => ({
      id: r.id,
      alertId: r.alertId,
      channel: r.channel,
      target: r.target,
      subject: r.subject,
      status: r.status,
      attempts: r.attempts,
      lastError: r.lastError,
      createdAt: r.createdAt.toISOString(),
      sentAt: r.sentAt?.toISOString() ?? null,
    }));
  }
}
