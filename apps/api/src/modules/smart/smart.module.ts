import {
  Body,
  Controller,
  Delete,
  Get,
  Global,
  Headers,
  HttpCode,
  Module,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  SMART_APP_SCOPES,
  smartAppCreateSchema,
  smartDecisionSchema,
  type SmartAppCreated,
  type SmartAppItem,
} from '@yangbenbu/shared';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, Public, ReqMeta, RequirePermissions } from '../../common/decorators';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { fhirBaseUrl } from '../fhir/fhir-base-url';
import { CurrentPatient, PatientGuard, type PatientAuth } from '../patient-auth/patient.guard';
import { OAuthError, SmartService } from './smart.service';

/** 只取字串參數（重複的參數視為無效，避免陣列混入） */
function strings(input: unknown): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>))
    if (typeof v === 'string') out[k] = v;
  return out;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function basicCredentials(header: string | undefined) {
  return /^Basic\s+(\S+)$/i.exec(header ?? '')?.[1];
}

/** OAuth 端點的錯誤：RFC 6749 規定的 JSON 格式，不能被快取 */
async function oauth<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | undefined> {
  void reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof OAuthError)) throw err;
    if (err.status === 401) void reply.header('www-authenticate', 'Basic realm="smart"');
    void reply.status(err.status).send({ error: err.error, error_description: err.description });
    return undefined;
  }
}

/**
 * SMART on FHIR（App Launch 2.x，standalone patient launch）：
 * 病患在 LINE 病患端授權第三方 App 讀取自己的資料。
 */
@Controller()
@Public()
export class SmartOAuthController {
  constructor(private readonly smart: SmartService) {}

  /** 探索文件：App 由 FHIR 伺服器網址找到授權與 token 端點 */
  @Get('fhir/.well-known/smart-configuration')
  configuration() {
    const base = fhirBaseUrl().replace(/\/fhir$/, '');
    return {
      issuer: fhirBaseUrl(),
      authorization_endpoint: `${base}/smart/authorize`,
      token_endpoint: `${base}/smart/token`,
      revocation_endpoint: `${base}/smart/revoke`,
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      response_types_supported: ['code'],
      scopes_supported: ['launch/patient', ...SMART_APP_SCOPES],
      code_challenge_methods_supported: ['S256'],
      capabilities: [
        'launch-standalone',
        'client-public',
        'client-confidential-symmetric',
        'context-standalone-patient',
        'permission-patient',
        'permission-offline',
        'permission-v1',
        'permission-v2',
      ],
    };
  }

  @Get('smart/authorize')
  async authorize(@Query() query: unknown, @Res() reply: FastifyReply) {
    try {
      const location = await this.smart.authorize(strings(query));
      return reply.status(302).header('location', location).send();
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      // client_id／redirect_uri 不正確時不能導回 App：直接顯示錯誤
      return reply
        .status(400)
        .header('content-type', 'text/html; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(
          `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>授權失敗</title>` +
            `<body style="font-family:sans-serif;padding:24px;line-height:1.6"><h1 style="font-size:20px">無法授權</h1>` +
            `<p>${escapeHtml(err.description)}</p><p style="color:#666">請回到 App 重新操作，或聯絡 App 的開發者。</p>`,
        );
    }
  }

  @Post('smart/token')
  @HttpCode(200)
  token(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return oauth(reply, () => this.smart.token(strings(body), basicCredentials(authorization)));
  }

  /** RFC 7009 */
  @Post('smart/revoke')
  @HttpCode(200)
  async revoke(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await oauth(reply, () =>
      this.smart.revokeToken(strings(body), basicCredentials(authorization)),
    );
    return '';
  }
}

const requestQuery = z.object({ request: z.string().min(1).max(4000) });

/** 病患端：同意畫面與已授權的 App */
@Controller('me/smart')
@Public()
@UseGuards(PatientGuard)
export class SmartPatientController {
  constructor(private readonly smart: SmartService) {}

  @Get('request')
  request(
    @CurrentPatient() p: PatientAuth,
    @Query(new ZodPipe(requestQuery)) q: z.output<typeof requestQuery>,
  ) {
    return this.smart.requestInfo(q.request, p);
  }

  @Post('decision')
  @HttpCode(200)
  decide(
    @CurrentPatient() p: PatientAuth,
    @Body(new ZodPipe(smartDecisionSchema)) body: z.output<typeof smartDecisionSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.smart.decide(body.request, body.approve, p, meta);
  }

  @Get('grants')
  grants(@CurrentPatient() p: PatientAuth) {
    return this.smart.grants(p);
  }

  @Delete('grants/:id')
  @HttpCode(204)
  revoke(
    @CurrentPatient() p: PatientAuth,
    @Param('id', UuidPipe) id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.smart.revokeGrant(p, id, meta);
  }
}

/** 管理者：註冊可讓病患授權的 App */
@Controller('integration/smart-apps')
@RequirePermissions('integration:manage')
export class SmartAppsController {
  constructor(private readonly smart: SmartService) {}

  @Get()
  list(@CurrentAuth() auth: AuthContext): Promise<SmartAppItem[]> {
    return this.smart.listApps(auth.clinicId);
  }

  @Post()
  create(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Body(new ZodPipe(smartAppCreateSchema)) body: z.output<typeof smartAppCreateSchema>,
  ): Promise<SmartAppCreated> {
    return this.smart.createApp(auth, body, meta);
  }

  @Delete(':id')
  @HttpCode(204)
  revoke(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
  ) {
    return this.smart.revokeApp(auth, id, meta);
  }
}

@Global()
@Module({
  controllers: [SmartOAuthController, SmartPatientController, SmartAppsController],
  providers: [SmartService],
  exports: [SmartService],
})
export class SmartModule {}
