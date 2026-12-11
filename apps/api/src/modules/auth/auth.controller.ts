import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import {
  LOGIN_RATE_LIMIT,
  loginSchema,
  switchClinicSchema,
  totpCodeSchema,
  type LoginInput,
  type TotpCodeInput,
} from '@yangbenbu/shared';
import type { FastifyReply } from 'fastify';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import {
  AllowMfaEnrollment,
  AllowMfaPending,
  CurrentAuth,
  Public,
  ReqMeta,
} from '../../common/decorators';
import { RateLimitService } from '../../common/rate-limit.service';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { env } from '../../config/env';
import { AuditService } from '../audit/audit.service';
import { AuthService } from './auth.service';

const LOGIN_WINDOW_MS = LOGIN_RATE_LIMIT.windowMinutes * 60_000;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly rateLimit: RateLimitService,
    private readonly audit: AuditService,
  ) {}

  /** 登入頁需要的公開設定（執行期決定，不必重新建置前端） */
  @Public()
  @Get('options')
  options(): { demoMode: boolean } {
    return { demoMode: env().DEMO_MODE };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @Body(new ZodPipe(loginSchema)) body: LoginInput,
    @Res({ passthrough: true }) reply: FastifyReply,
    @ReqMeta() meta: RequestMeta,
  ) {
    // 同一個 IP 登入失敗太多次就先擋下（帳號鎖定只擋單一帳號，這裡擋換帳號猜密碼）
    const key = `login:${meta.ip ?? 'unknown'}`;
    const max = env().LOGIN_RATE_LIMIT_MAX;
    const used = this.rateLimit.peek(key);
    if (used.count >= max) {
      await this.audit.record({
        clinicId: null,
        action: 'auth.login',
        outcome: 'DENIED',
        metadata: { reason: 'rate_limited' },
        meta,
      });
      reply.header('Retry-After', used.resetSeconds);
      throw new HttpException(
        {
          code: 'RATE_LIMITED',
          message: `登入失敗次數過多，請 ${Math.ceil(used.resetSeconds / 60)} 分鐘後再試`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    try {
      return await this.auth.login(body, reply, meta);
    } catch (err) {
      if (err instanceof UnauthorizedException) this.rateLimit.hit(key, max, LOGIN_WINDOW_MS);
      throw err;
    }
  }

  @AllowMfaPending()
  @Post('mfa/verify')
  @HttpCode(200)
  verifyMfa(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(totpCodeSchema)) body: TotpCodeInput,
    @Res({ passthrough: true }) reply: FastifyReply,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.auth.verifyMfa(auth, body.code, reply, meta);
  }

  @AllowMfaEnrollment()
  @Get('me')
  me(@CurrentAuth() auth: AuthContext) {
    return this.auth.me(auth);
  }

  @Post('switch-clinic')
  @HttpCode(204)
  switchClinic(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(switchClinicSchema)) body: { clinicId: string },
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.auth.switchClinic(auth, body.clinicId, meta);
  }

  @AllowMfaPending()
  @AllowMfaEnrollment()
  @Post('logout')
  @HttpCode(204)
  logout(
    @CurrentAuth() auth: AuthContext,
    @Res({ passthrough: true }) reply: FastifyReply,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.auth.logout(auth, reply, meta);
  }

  @AllowMfaEnrollment()
  @Post('mfa/setup')
  @HttpCode(200)
  setupMfa(@CurrentAuth() auth: AuthContext) {
    return this.auth.setupMfa(auth);
  }

  @AllowMfaEnrollment()
  @Post('mfa/enable')
  @HttpCode(204)
  enableMfa(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(totpCodeSchema)) body: TotpCodeInput,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.auth.enableMfa(auth, body.code, meta);
  }
}
