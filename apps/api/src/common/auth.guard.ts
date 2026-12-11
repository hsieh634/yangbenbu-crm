import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { membershipPermissions } from './membership-permissions';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env';
import { AuditService, withApiKey } from '../modules/audit/audit.service';
import { ApiKeyService } from '../modules/auth/api-key.service';
import { SessionService } from '../modules/auth/session.service';
import { SmartService } from '../modules/smart/smart.service';
import { RateLimitService } from './rate-limit.service';
import {
  ALLOW_API_KEY,
  ALLOW_MFA_ENROLLMENT,
  ALLOW_MFA_PENDING,
  ALLOW_SMART,
  IS_PUBLIC,
  requestMeta,
} from './decorators';

/**
 * 全域認證守衛：
 * 1. 驗證 Session cookie（閒置逾時、絕對逾時、撤銷）
 * 2. 確認員工帳號與目前診所的職務仍然有效
 * 3. 兩步驟驗證：尚未通過 → 只能呼叫驗證 API；強制啟用但未設定 → 只能呼叫設定 API
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    private readonly apiKeys: ApiKeyService,
    private readonly rateLimit: RateLimitService,
    private readonly audit: AuditService,
    private readonly smart: SmartService,
  ) {}

  private applyRateLimit(ctx: ExecutionContext, key: string) {
    const reply = ctx.switchToHttp().getResponse<FastifyReply>();
    const rl = this.rateLimit.hit(key, env().API_KEY_RATE_LIMIT_PER_MINUTE, 60_000);
    reply.header('RateLimit-Limit', rl.limit);
    reply.header('RateLimit-Remaining', rl.remaining);
    reply.header('RateLimit-Reset', rl.resetSeconds);
    if (!rl.allowed) {
      reply.header('Retry-After', rl.resetSeconds);
      throw new HttpException(
        {
          code: 'RATE_LIMITED',
          message: `呼叫太頻繁：每分鐘最多 ${rl.limit} 次，請 ${rl.resetSeconds} 秒後再試`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const flag = (key: string) =>
      this.reflector.getAllAndOverride<boolean>(key, [ctx.getHandler(), ctx.getClass()]) ?? false;
    if (flag(IS_PUBLIC)) return true;

    const req = ctx.switchToHttp().getRequest<FastifyRequest>();

    // 介接 API 金鑰：只有標示 @AllowApiKey() 的端點（FHIR 唯讀 API、HIS 匯入）接受，權限依金鑰範圍
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];

    // SMART on FHIR：病患授權第三方 App 的 access token，只接受 @AllowSmart() 的端點（FHIR 讀取）
    if (bearer && this.smart.isSmartToken(bearer)) {
      if (!flag(ALLOW_SMART))
        throw new ForbiddenException({
          code: 'SMART_NOT_ALLOWED',
          message: 'SMART App 只能讀取 FHIR 資料',
        });
      const auth = await this.smart.authenticate(bearer);
      if (!auth) {
        const reply = ctx.switchToHttp().getResponse<FastifyReply>();
        reply.header('WWW-Authenticate', 'Bearer error="invalid_token"');
        throw new UnauthorizedException({
          code: 'INVALID_TOKEN',
          message: 'Access token 無效、已過期或授權已撤銷',
        });
      }
      this.applyRateLimit(ctx, `smart:${auth.smart!.grantId}`);
      req.auth = auth;
      return true;
    }

    if (bearer && flag(ALLOW_API_KEY)) {
      const result = await this.apiKeys.authenticate(bearer, req.ip ?? null);
      if (!result.ok && result.reason === 'invalid')
        throw new UnauthorizedException({
          code: 'INVALID_API_KEY',
          message: 'API 金鑰無效或已撤銷',
        });
      if (!result.ok) {
        await this.audit.record({
          clinicId: result.auth.clinicId,
          actorStaffId: result.auth.staffId,
          actorRole: result.auth.role,
          action: 'access.denied',
          outcome: 'DENIED',
          metadata: withApiKey(result.auth, { reason: 'ip_not_allowed', route: req.url }),
          meta: requestMeta(req),
        });
        throw new ForbiddenException({
          code: 'API_KEY_IP_NOT_ALLOWED',
          message: `這把 API 金鑰不允許從 ${result.ip ?? '此'} IP 呼叫`,
        });
      }

      // 每把金鑰每分鐘的呼叫上限
      this.applyRateLimit(ctx, `api-key:${result.auth.apiKey!.id}`);
      req.auth = result.auth;
      return true;
    }

    const session = await this.sessions.resolve(req);
    if (!session)
      throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: '請重新登入' });

    const { staff } = session;
    const membership = staff.memberships.find(
      (m) => m.clinicId === session.activeClinicId && m.isActive,
    );
    if (!staff.isActive || !membership) {
      await this.sessions.revoke(session.id);
      throw new UnauthorizedException({
        code: 'ACCOUNT_DISABLED',
        message: '帳號或診所權限已停用',
      });
    }

    if (session.mfaPending && !flag(ALLOW_MFA_PENDING)) {
      throw new UnauthorizedException({ code: 'MFA_REQUIRED', message: '請完成兩步驟驗證' });
    }
    if (env().REQUIRE_MFA && !staff.totpEnabled && !flag(ALLOW_MFA_ENROLLMENT)) {
      throw new ForbiddenException({
        code: 'MFA_ENROLLMENT_REQUIRED',
        message: '本診所要求啟用兩步驟驗證，請先完成設定',
      });
    }

    req.auth = {
      sessionId: session.id,
      staffId: staff.id,
      staffName: staff.name,
      clinicId: membership.clinicId,
      role: membership.role,
      permissions: new Set(membershipPermissions(membership)),
      mfaEnabled: staff.totpEnabled,
    };
    return true;
  }
}
