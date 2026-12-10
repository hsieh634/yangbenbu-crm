import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Injectable,
  Logger,
  Module,
  ForbiddenException,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  decryptField,
  encryptField,
  enqueueLineMessage,
  patientLink,
  salutation,
} from '@yangbenbu/db';
import {
  careMessageSchema,
  clinicSlugSchema,
  inviteCreateSchema,
  lineSettingsSchema,
  uuidSchema,
  type LineBindingInfo,
  type LineSettings,
  type OutboundMessageItem,
} from '@yangbenbu/shared';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, Public, ReqMeta, RequirePermissions } from '../../common/decorators';
import { PrismaService } from '../../common/prisma.service';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { env } from '../../config/env';
import { AuditService } from '../audit/audit.service';
import { PatientSessionService } from '../patient-auth/patient-session.service';
import { findPatientOrThrow } from '../patients/patients.service';

const INVITE_DAYS = 14;
const messagesQuery = z.object({
  patientId: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/**
 * LINE 整合（後台）：設定、問卷邀請、綁定狀態、關懷訊息、發送紀錄、Webhook。
 * 訊息只寫入佇列，由 Worker 發送（示範模式或未設定 LINE 時記錄為「模擬送出」）。
 */
@Injectable()
export class LineService {
  private readonly logger = new Logger(LineService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly patientSessions: PatientSessionService,
  ) {}

  private async clinic(clinicId: string) {
    return this.prisma.clinic.findUniqueOrThrow({ where: { id: clinicId } });
  }

  async settings(auth: AuthContext): Promise<LineSettings> {
    const c = await this.clinic(auth.clinicId);
    return {
      lineLoginChannelId: c.lineLoginChannelId,
      liffId: c.liffId,
      hasChannelSecret: !!c.lineChannelSecretEnc,
      hasAccessToken: !!c.lineAccessTokenEnc,
      webhookPath: `/api/v1/line/webhook/${c.slug}`,
      liffPath: `/liff/${c.slug}`,
    };
  }

  /** 金鑰只寫不讀：加密儲存，API 只回傳「是否已設定」 */
  async updateSettings(
    auth: AuthContext,
    input: z.output<typeof lineSettingsSchema>,
    meta: RequestMeta,
  ) {
    // 公開示範站所有人共用同一組管理者帳號：改了 LINE 設定會讓其他試用者無法模擬登入
    if (env().DEMO_MODE) {
      throw new ForbiddenException({
        code: 'DEMO_READONLY',
        message: '示範站不開放修改 LINE 設定，正式部署後即可設定',
      });
    }
    const data: Record<string, string | null> = {};
    if (input.lineLoginChannelId !== undefined)
      data.lineLoginChannelId = input.lineLoginChannelId || null;
    if (input.liffId !== undefined) data.liffId = input.liffId || null;
    if (input.channelSecret !== undefined)
      data.lineChannelSecretEnc = input.channelSecret ? encryptField(input.channelSecret) : null;
    if (input.accessToken !== undefined)
      data.lineAccessTokenEnc = input.accessToken ? encryptField(input.accessToken) : null;
    await this.prisma.clinic.update({ where: { id: auth.clinicId }, data });
    await this.audit.record({
      clinicId: auth.clinicId,
      actorStaffId: auth.staffId,
      actorRole: auth.role,
      action: 'settings.line.update',
      outcome: 'SUCCESS',
      resourceType: 'Clinic',
      // 只記錄改了哪些欄位，金鑰本身不進稽核
      metadata: { changed: Object.keys(data) },
      meta,
    });
    return this.settings(auth);
  }

  private async linkOpts(clinicId: string) {
    const c = await this.clinic(clinicId);
    return { c, opts: { liffId: c.liffId, appUrl: env().PUBLIC_APP_URL, clinicSlug: c.slug } };
  }

  /** 發送問卷：建立邀請（同一份問卷同時只有一筆待填），已綁定 LINE 的病患會收到連結 */
  async invite(auth: AuthContext, patientId: string, templateId: string, meta: RequestMeta) {
    const { c } = await this.linkOpts(auth.clinicId);
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const patient = await findPatientOrThrow(tx, patientId);
      const template = await tx.questionnaireTemplate.findFirst({
        where: { id: templateId, isActive: true },
      });
      if (!template)
        throw new NotFoundException({ code: 'TEMPLATE_NOT_FOUND', message: '找不到問卷' });
      const existing = await tx.questionnaireInvite.findFirst({
        where: { patientId, templateId, status: 'PENDING' },
      });
      const expiresAt = new Date(Date.now() + INVITE_DAYS * 86_400_000);
      const invite = existing
        ? await tx.questionnaireInvite.update({ where: { id: existing.id }, data: { expiresAt } })
        : await tx.questionnaireInvite.create({
            data: { patientId, templateId, expiresAt, createdById: auth.staffId },
          });
      const delivery = await enqueueLineMessage(tx, {
        patientId,
        kind: 'QUESTIONNAIRE_INVITE',
        linkPath: `/questionnaires/${invite.id}`,
        dedupeKey: `invite:${invite.id}:${Date.now()}`,
        createdById: auth.staffId,
        body: `${salutation(patient.name, patient.gender)}您好，${c.name}邀請您填寫「${template.name}」，可以分次填寫，請於 ${INVITE_DAYS} 天內完成。`,
      });
      await this.audit.log(tx, auth, meta, 'questionnaire.invite', {
        resourceType: 'QuestionnaireInvite',
        resourceId: invite.id,
        patientId,
        metadata: { template: template.code, delivery: delivery.status },
      });
      return { inviteId: invite.id, delivery: delivery.status };
    });
  }

  async binding(auth: AuthContext, patientId: string): Promise<LineBindingInfo> {
    const b = await this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      return tx.lineBinding.findFirst({ where: { patientId, unboundAt: null } });
    });
    return {
      bound: !!b,
      displayName: b?.displayName ?? null,
      boundAt: b?.boundAt.toISOString() ?? null,
      blocked: !!b?.blockedAt,
    };
  }

  /** 櫃檯解除綁定（例如病患換手機、綁錯人）：該 LINE 帳號立即登出 */
  async unbind(auth: AuthContext, patientId: string, meta: RequestMeta) {
    const lineUserIds = await this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      const active = await tx.lineBinding.findMany({ where: { patientId, unboundAt: null } });
      await tx.lineBinding.updateMany({
        where: { patientId, unboundAt: null },
        data: { unboundAt: new Date() },
      });
      await this.audit.log(tx, auth, meta, 'line.unbind', {
        resourceType: 'LineBinding',
        patientId,
        metadata: { count: active.length },
      });
      return active.map((b) => b.lineUserId);
    });
    for (const id of lineUserIds) await this.patientSessions.revokeForLineUser(auth.clinicId, id);
  }

  async careMessage(auth: AuthContext, patientId: string, text: string, meta: RequestMeta) {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      const r = await enqueueLineMessage(tx, {
        patientId,
        kind: 'CARE_MESSAGE',
        body: text,
        linkPath: '/',
        createdById: auth.staffId,
      });
      await this.audit.log(tx, auth, meta, 'line.care_message', {
        resourceType: 'OutboundMessage',
        resourceId: r.status === 'queued' ? r.id : undefined,
        patientId,
        metadata: { delivery: r.status },
      });
      return { delivery: r.status };
    });
  }

  async messages(
    auth: AuthContext,
    q: z.infer<typeof messagesQuery>,
    meta: RequestMeta,
  ): Promise<OutboundMessageItem[]> {
    const { opts } = await this.linkOpts(auth.clinicId);
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const rows = await tx.outboundMessage.findMany({
        where: { patientId: q.patientId },
        orderBy: { createdAt: 'desc' },
        take: q.limit,
      });
      const patients = new Map(
        (
          await tx.patient.findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.patientId))] } },
            select: { id: true, name: true, chartNo: true },
          })
        ).map((p) => [p.id, p]),
      );
      await this.audit.log(tx, auth, meta, 'line.messages.list', {
        resourceType: 'OutboundMessage',
        patientId: q.patientId,
        metadata: { returned: rows.length },
      });
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        status: r.status,
        patient: patients.get(r.patientId) ?? { id: r.patientId, name: '—', chartNo: '—' },
        body: decryptField(r.bodyEnc),
        link: r.linkPath !== null ? patientLink(opts, r.linkPath) : null,
        attempts: r.attempts,
        lastError: r.lastError,
        createdAt: r.createdAt.toISOString(),
        sentAt: r.sentAt?.toISOString() ?? null,
      }));
    });
  }

  /**
   * LINE Webhook：以 channel secret 驗證 X-Line-Signature（HMAC-SHA256），不符直接拒絕。
   * follow：回覆綁定連結；unfollow：停止對該帳號推播。
   */
  async webhook(slug: string, signature: string | undefined, rawBody: Buffer | undefined) {
    const c = await this.prisma.clinic.findUnique({ where: { slug } });
    if (!c?.lineChannelSecretEnc || !rawBody || !signature) throw new UnauthorizedException();
    const expected = createHmac('sha256', decryptField(c.lineChannelSecretEnc))
      .update(rawBody)
      .digest();
    const given = Buffer.from(signature, 'base64');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new UnauthorizedException({ code: 'BAD_SIGNATURE', message: 'signature mismatch' });
    }
    const body = JSON.parse(rawBody.toString('utf8')) as {
      events?: { type: string; replyToken?: string; source?: { userId?: string } }[];
    };
    for (const e of body.events ?? []) {
      const userId = e.source?.userId;
      if (!userId) continue;
      if (e.type === 'unfollow') {
        await this.prisma.tenant(c.id, (tx) =>
          tx.lineBinding.updateMany({
            where: { lineUserId: userId, unboundAt: null },
            data: { blockedAt: new Date() },
          }),
        );
      } else if (e.type === 'follow') {
        await this.prisma.tenant(c.id, (tx) =>
          tx.lineBinding.updateMany({
            where: { lineUserId: userId, unboundAt: null },
            data: { blockedAt: null },
          }),
        );
        if (e.replyToken && c.lineAccessTokenEnc && !env().DEMO_MODE) {
          const link = patientLink(
            { liffId: c.liffId, appUrl: env().PUBLIC_APP_URL, clinicSlug: c.slug },
            '/',
          );
          await fetch('https://api.line.me/v2/bot/message/reply', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${decryptField(c.lineAccessTokenEnc)}`,
            },
            body: JSON.stringify({
              replyToken: e.replyToken,
              messages: [
                {
                  type: 'text',
                  text: `歡迎加入${c.name}！點選下方連結綁定您的養本簿，即可查看預約、療程與調理建議。\n\n${link}`,
                },
              ],
            }),
            signal: AbortSignal.timeout(8000),
          }).catch((err: Error) => this.logger.warn({ err: err.message }, 'LINE 回覆失敗'));
        }
      }
    }
    return { ok: true };
  }
}

@Controller()
export class LineController {
  constructor(private readonly line: LineService) {}

  @Get('clinic/line')
  @RequirePermissions('settings:manage')
  settings(@CurrentAuth() auth: AuthContext) {
    return this.line.settings(auth);
  }

  @Put('clinic/line')
  @RequirePermissions('settings:manage')
  updateSettings(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(lineSettingsSchema)) body: z.output<typeof lineSettingsSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.line.updateSettings(auth, body, meta);
  }

  @Post('patients/:id/questionnaire-invites')
  @RequirePermissions('questionnaire:assign')
  invite(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(inviteCreateSchema)) body: z.output<typeof inviteCreateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.line.invite(auth, id, body.templateId, meta);
  }

  @Get('patients/:id/line')
  @RequirePermissions('patient:read')
  binding(@CurrentAuth() auth: AuthContext, @Param('id', UuidPipe) id: string) {
    return this.line.binding(auth, id);
  }

  @Post('patients/:id/line/unbind')
  @HttpCode(204)
  @RequirePermissions('patient:write')
  unbind(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.line.unbind(auth, id, meta);
  }

  @Post('patients/:id/line/messages')
  @RequirePermissions('follow_up:write')
  careMessage(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(careMessageSchema)) body: z.output<typeof careMessageSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.line.careMessage(auth, id, body.text, meta);
  }

  @Get('line/messages')
  @RequirePermissions('settings:manage')
  messages(
    @CurrentAuth() auth: AuthContext,
    @Query(new ZodPipe(messagesQuery)) q: z.infer<typeof messagesQuery>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.line.messages(auth, q, meta);
  }

  @Public()
  @Post('line/webhook/:slug')
  @HttpCode(200)
  webhook(
    @Param('slug', new ZodPipe(clinicSlugSchema)) slug: string,
    @Headers('x-line-signature') signature: string | undefined,
    @Req() req: FastifyRequest & { rawBody?: Buffer },
  ) {
    return this.line.webhook(slug, signature, req.rawBody);
  }
}

@Module({ controllers: [LineController], providers: [LineService] })
export class LineModule {}
