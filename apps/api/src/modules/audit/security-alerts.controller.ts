import { Body, Controller, Get, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { detectSecurityAlerts } from '@yangbenbu/db';
import {
  type SecurityAlertItem,
  securityAlertAckSchema,
  securityAlertQuerySchema,
  securityAlertSummary,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { ClinicTimeService } from '../../common/clinic-time.service';
import { CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { PrismaService } from '../../common/prisma.service';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { env } from '../../config/env';
import { AuditService } from './audit.service';

/**
 * 異常存取告警。Worker 每 5 分鐘掃描稽核紀錄產生；管理者在這裡檢視與確認。
 * 告警只記錄員工、時段、次數與動作種類，不含病患資料——要追查是哪些病患，回到稽核紀錄頁查詢。
 */
@Controller('security/alerts')
export class SecurityAlertsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clinicTime: ClinicTimeService,
  ) {}

  @Get()
  @RequirePermissions('audit:read')
  async list(
    @CurrentAuth() auth: AuthContext,
    @Query(new ZodPipe(securityAlertQuerySchema)) query: z.output<typeof securityAlertQuerySchema>,
  ): Promise<SecurityAlertItem[]> {
    const rows = await this.prisma.tenant(auth.clinicId, (tx) =>
      tx.securityAlert.findMany({
        where: { status: query.status },
        include: {
          actor: { select: { id: true, name: true, memberships: true } },
          acknowledgedBy: { select: { name: true } },
          notifications: { select: { channel: true, status: true }, orderBy: { createdAt: 'asc' } },
        },
        orderBy: [{ status: 'asc' }, { windowStart: 'desc' }],
        take: 200,
      }),
    );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      actor: {
        id: r.actor.id,
        name: r.actor.name,
        role: r.actor.memberships.find((m) => m.clinicId === auth.clinicId)?.role ?? null,
      },
      windowStart: r.windowStart.toISOString(),
      windowEnd: r.windowEnd.toISOString(),
      count: r.count,
      summary: securityAlertSummary(r.kind, r.count),
      details: (r.details as SecurityAlertItem['details']) ?? null,
      acknowledgedBy: r.acknowledgedBy?.name ?? null,
      acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
      note: r.note,
      createdAt: r.createdAt.toISOString(),
      notifications: r.notifications,
    }));
  }

  /** 側邊欄徽章用：未處理的告警數 */
  @Get('summary')
  @RequirePermissions('audit:read')
  async summary(@CurrentAuth() auth: AuthContext): Promise<{ open: number }> {
    const open = await this.prisma.tenant(auth.clinicId, (tx) =>
      tx.securityAlert.count({ where: { status: 'OPEN' } }),
    );
    return { open };
  }

  /** 立即掃描一次（不必等 Worker），回傳新增與更新的筆數 */
  @Post('scan')
  @RequirePermissions('audit:read')
  async scan(@CurrentAuth() auth: AuthContext): Promise<{ created: number; updated: number }> {
    const timezone = await this.clinicTime.timezone(auth.clinicId);
    return this.prisma.tenant(auth.clinicId, (tx) =>
      detectSecurityAlerts(tx, auth.clinicId, {
        timezone,
        appUrl: env().PUBLIC_APP_URL.replace(/\/$/, ''),
      }),
    );
  }

  @Post(':id/acknowledge')
  @RequirePermissions('audit:read')
  async acknowledge(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(securityAlertAckSchema)) body: z.output<typeof securityAlertAckSchema>,
  ): Promise<{ status: 'ok' }> {
    await this.prisma.tenant(auth.clinicId, async (tx) => {
      const alert = await tx.securityAlert.findUnique({ where: { id } });
      if (!alert) throw new NotFoundException({ code: 'NOT_FOUND', message: '找不到這筆告警' });
      if (alert.status === 'ACKNOWLEDGED') return;
      await tx.securityAlert.update({
        where: { id },
        data: {
          status: 'ACKNOWLEDGED',
          acknowledgedById: auth.staffId,
          acknowledgedAt: new Date(),
          note: body.note || null,
        },
      });
      await this.audit.log(tx, auth, meta, 'security_alert.acknowledge', {
        resourceType: 'SecurityAlert',
        resourceId: id,
        metadata: { kind: alert.kind, actorStaffId: alert.actorStaffId },
      });
    });
    return { status: 'ok' };
  }
}
