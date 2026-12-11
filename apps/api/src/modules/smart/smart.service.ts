import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { decryptField, encryptField } from '@yangbenbu/db';
import {
  parseSmartScopes,
  SMART_ACCESS_TOKEN_PREFIX,
  SMART_ACCESS_TTL_SECONDS,
  SMART_APPS_MAX,
  SMART_CLIENT_ID_PREFIX,
  SMART_CODE_TTL_SECONDS,
  SMART_REFRESH_TTL_DAYS,
  SMART_REQUEST_TTL_SECONDS,
  type SmartAppCreated,
  type smartAppCreateSchema,
  type SmartAppItem,
  type SmartAuthorizeInfo,
  type SmartGrantItem,
  smartPermissions,
  smartResourcesOf,
  urlHost,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { PrismaService } from '../../common/prisma.service';
import { env } from '../../config/env';
import { AuditService } from '../audit/audit.service';
import { boundPatientId, type PatientAuth } from '../patient-auth/patient.guard';
import { fhirBaseUrl } from '../fhir/fhir-base-url';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const random = (bytes = 32) => randomBytes(bytes).toString('base64url');
const TOUCH_INTERVAL_MS = 60_000;

/** OAuth 2.0 錯誤（RFC 6749 §5.2）：以 { error, error_description } 回應，不走 Problem Details */
export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

/** App 導向授權後、病患同意前的請求內容：加密後放在網址，不需要暫存資料表 */
interface PendingRequest {
  v: 1;
  clinicId: string;
  appId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  challenge: string;
  exp: number;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
  patient: string;
  refresh_token?: string;
}

function withParams(uri: string, params: Record<string, string>): string {
  const q = new URLSearchParams(params).toString();
  return `${uri}${uri.includes('?') ? '&' : '?'}${q}`;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

@Injectable()
export class SmartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ── 管理者：註冊 App ──────────────────────────────────────────────
  private toItem(a: {
    id: string;
    clientId: string;
    name: string;
    redirectUris: string[];
    confidential: boolean;
    scopes: string[];
    createdAt: Date;
    revokedAt: Date | null;
    _count: { grants: number };
  }): SmartAppItem {
    return {
      id: a.id,
      clientId: a.clientId,
      name: a.name,
      redirectUris: a.redirectUris,
      confidential: a.confidential,
      scopes: a.scopes,
      activeGrants: a._count.grants,
      createdAt: a.createdAt.toISOString(),
      revokedAt: a.revokedAt?.toISOString() ?? null,
    };
  }

  private readonly activeGrantCount = {
    _count: { select: { grants: { where: { revokedAt: null } } } },
  } as const;

  async listApps(clinicId: string): Promise<SmartAppItem[]> {
    const rows = await this.prisma.smartApp.findMany({
      where: { clinicId },
      include: this.activeGrantCount,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((a) => this.toItem(a));
  }

  async createApp(
    auth: AuthContext,
    input: z.output<typeof smartAppCreateSchema>,
    meta: RequestMeta,
  ): Promise<SmartAppCreated> {
    const active = await this.prisma.smartApp.count({
      where: { clinicId: auth.clinicId, revokedAt: null },
    });
    if (active >= SMART_APPS_MAX) {
      throw new ConflictException({
        code: 'TOO_MANY_APPS',
        message: `每家診所最多 ${SMART_APPS_MAX} 個有效的 App，請先停用不再使用的 App`,
      });
    }
    const secret = input.confidential ? `ybss_${random()}` : null;
    const row = await this.prisma.smartApp.create({
      data: {
        clinicId: auth.clinicId,
        clientId: `${SMART_CLIENT_ID_PREFIX}${random(12)}`,
        name: input.name,
        redirectUris: [...new Set(input.redirectUris)],
        confidential: input.confidential,
        secretHash: secret ? sha256(secret) : null,
        scopes: [...new Set(input.scopes)],
        createdById: auth.staffId,
      },
      include: this.activeGrantCount,
    });
    await this.prisma.tenant(auth.clinicId, (tx) =>
      this.audit.log(tx, auth, meta, 'smart.app.create', {
        resourceType: 'SmartApp',
        resourceId: row.id,
        metadata: {
          name: row.name,
          clientId: row.clientId,
          confidential: row.confidential,
          scopes: row.scopes,
          redirectHosts: row.redirectUris.map((u) => urlHost(u)),
        },
      }),
    );
    return { ...this.toItem(row), clientSecret: secret };
  }

  /** 停用 App：所有病患的授權與 token 立即失效 */
  async revokeApp(auth: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    const app = await this.prisma.smartApp.findFirst({ where: { id, clinicId: auth.clinicId } });
    if (!app) throw new NotFoundException();
    if (app.revokedAt) return;
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.smartApp.update({ where: { id }, data: { revokedAt: now } }),
      this.prisma.smartToken.updateMany({
        where: { grant: { appId: id }, revokedAt: null },
        data: { revokedAt: now },
      }),
    ]);
    await this.prisma.tenant(auth.clinicId, (tx) =>
      this.audit.log(tx, auth, meta, 'smart.app.revoke', {
        resourceType: 'SmartApp',
        resourceId: id,
        metadata: { name: app.name, clientId: app.clientId },
      }),
    );
  }

  // ── 授權端點：App 把病患導來這裡 ─────────────────────────────────────
  /**
   * 驗證授權請求，回傳要導向的網址：
   * - client_id 或 redirect_uri 不正確時不能導回 App（可能是釣魚），直接顯示錯誤（拋出 OAuthError）
   * - 其他錯誤依 OAuth 規範導回 App 並帶 error
   * - 正確時導向病患端的同意畫面
   */
  async authorize(q: Record<string, string | undefined>): Promise<string> {
    const app = q.client_id
      ? await this.prisma.smartApp.findUnique({
          where: { clientId: q.client_id },
          include: { clinic: { select: { slug: true } } },
        })
      : null;
    if (!app || app.revokedAt) throw new OAuthError('invalid_client', '找不到這個 App 或已停用');
    if (!q.redirect_uri || !app.redirectUris.includes(q.redirect_uri))
      throw new OAuthError('invalid_request', 'redirect_uri 與註冊的導向網址不符');

    const back = (error: string, description: string) =>
      withParams(q.redirect_uri!, {
        error,
        error_description: description,
        ...(q.state ? { state: q.state } : {}),
      });
    if (q.response_type !== 'code') return back('unsupported_response_type', '只支援 code');
    if (!q.state) return back('invalid_request', '缺少 state');
    if (q.aud !== fhirBaseUrl())
      return back('invalid_request', `aud 必須是 FHIR 伺服器網址 ${fhirBaseUrl()}`);
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge ?? ''))
      return back('invalid_request', '需要 PKCE（code_challenge_method=S256）');
    const scopes = parseSmartScopes(q.scope ?? '', app.scopes);
    if (scopes.resources.length === 0)
      return back('invalid_scope', '沒有可授權的資料範圍（只支援 patient/ 開頭的讀取範圍）');

    const pending: PendingRequest = {
      v: 1,
      clinicId: app.clinicId,
      appId: app.id,
      redirectUri: q.redirect_uri,
      scopes: scopes.granted,
      state: q.state,
      challenge: q.code_challenge!,
      exp: Date.now() + SMART_REQUEST_TTL_SECONDS * 1000,
    };
    const request = encryptField(JSON.stringify(pending));
    const base = env().PUBLIC_APP_URL.replace(/\/$/, '');
    return `${base}/liff/${app.clinic.slug}/authorize?request=${encodeURIComponent(request)}`;
  }

  private async pending(request: string, patient: PatientAuth) {
    let p: PendingRequest;
    try {
      p = JSON.parse(decryptField(request)) as PendingRequest;
    } catch {
      throw new NotFoundException({ code: 'INVALID_REQUEST', message: '授權連結無效' });
    }
    if (p.v !== 1 || p.exp < Date.now())
      throw new NotFoundException({
        code: 'REQUEST_EXPIRED',
        message: '授權連結已過期，請回到 App 重新開始',
      });
    if (p.clinicId !== patient.clinicId)
      throw new ForbiddenException({
        code: 'CLINIC_MISMATCH',
        message: '這個 App 是其他診所註冊的，無法授權',
      });
    const app = await this.prisma.smartApp.findFirst({
      where: { id: p.appId, clinicId: p.clinicId, revokedAt: null },
      include: { clinic: { select: { name: true } } },
    });
    if (!app) throw new NotFoundException({ code: 'APP_REVOKED', message: '這個 App 已停用' });
    return { p, app };
  }

  async requestInfo(request: string, patient: PatientAuth): Promise<SmartAuthorizeInfo> {
    boundPatientId(patient);
    const { p, app } = await this.pending(request, patient);
    return {
      appName: app.name,
      clinicName: app.clinic.name,
      resources: smartResourcesOf(p.scopes),
      offline: p.scopes.includes('offline_access'),
      redirectHost: urlHost(p.redirectUri) ?? '',
    };
  }

  /** 病患同意或拒絕：回傳導回 App 的網址 */
  async decide(
    request: string,
    approve: boolean,
    patient: PatientAuth,
    meta: RequestMeta,
  ): Promise<{ redirect: string }> {
    const patientId = boundPatientId(patient);
    const { p, app } = await this.pending(request, patient);
    if (!approve) {
      await this.audit.record({
        clinicId: p.clinicId,
        actorPatientId: patientId,
        action: 'smart.authorize.deny',
        outcome: 'SUCCESS',
        patientId,
        resourceType: 'SmartApp',
        resourceId: app.id,
        metadata: { smartApp: { id: app.id, name: app.name } },
        meta,
      });
      return {
        redirect: withParams(p.redirectUri, {
          error: 'access_denied',
          error_description: '病患拒絕授權',
          state: p.state,
        }),
      };
    }
    const code = random();
    await this.prisma.$transaction(async (tx) => {
      const grant = await tx.smartGrant.upsert({
        where: { appId_patientId: { appId: app.id, patientId } },
        create: { clinicId: p.clinicId, appId: app.id, patientId, scopes: p.scopes },
        update: { scopes: p.scopes, revokedAt: null },
      });
      await tx.smartToken.create({
        data: {
          tokenHash: sha256(code),
          kind: 'CODE',
          grantId: grant.id,
          scopes: p.scopes,
          redirectUri: p.redirectUri,
          codeChallenge: p.challenge,
          expiresAt: new Date(Date.now() + SMART_CODE_TTL_SECONDS * 1000),
        },
      });
    });
    await this.audit.record({
      clinicId: p.clinicId,
      actorPatientId: patientId,
      action: 'smart.authorize',
      outcome: 'SUCCESS',
      patientId,
      resourceType: 'SmartApp',
      resourceId: app.id,
      metadata: { smartApp: { id: app.id, name: app.name }, scopes: p.scopes },
      meta,
    });
    return { redirect: withParams(p.redirectUri, { code, state: p.state }) };
  }

  // ── Token 端點 ────────────────────────────────────────────────────
  private async client(body: Record<string, string | undefined>, basic: string | undefined) {
    let clientId = body.client_id;
    let secret = body.client_secret;
    if (basic) {
      const decoded = Buffer.from(basic, 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i > 0) {
        clientId = decodeURIComponent(decoded.slice(0, i));
        secret = decodeURIComponent(decoded.slice(i + 1));
      }
    }
    const app = clientId
      ? await this.prisma.smartApp.findUnique({ where: { clientId } })
      : null;
    if (!app || app.revokedAt) throw new OAuthError('invalid_client', '用戶端驗證失敗', 401);
    if (app.confidential && (!secret || !safeEqual(sha256(secret), app.secretHash ?? '')))
      throw new OAuthError('invalid_client', '用戶端驗證失敗', 401);
    return app;
  }

  /** 授權碼或 refresh token 被重複使用：可能已外洩，撤銷這個授權下所有 token */
  private async revokeGrantTokens(grantId: string) {
    await this.prisma.smartToken.updateMany({
      where: { grantId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async token(
    body: Record<string, string | undefined>,
    basic: string | undefined,
  ): Promise<TokenResponse> {
    const app = await this.client(body, basic);
    const invalid = (d: string) => new OAuthError('invalid_grant', d);

    let grantId: string;
    let scopes: string[];
    if (body.grant_type === 'authorization_code') {
      const code = await this.prisma.smartToken.findUnique({
        where: { tokenHash: sha256(body.code ?? '') },
        include: { grant: true },
      });
      if (!code || code.kind !== 'CODE' || code.grant.appId !== app.id)
        throw invalid('授權碼無效');
      if (code.usedAt) {
        await this.revokeGrantTokens(code.grantId);
        throw invalid('授權碼已使用過');
      }
      if (code.revokedAt || code.expiresAt < new Date() || code.grant.revokedAt)
        throw invalid('授權碼已過期');
      if (body.redirect_uri !== code.redirectUri) throw invalid('redirect_uri 不符');
      const challenge = createHash('sha256')
        .update(body.code_verifier ?? '')
        .digest('base64url');
      if (!body.code_verifier || challenge !== code.codeChallenge)
        throw invalid('code_verifier 不正確');
      const { count } = await this.prisma.smartToken.updateMany({
        where: { tokenHash: code.tokenHash, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (count === 0) throw invalid('授權碼已使用過');
      grantId = code.grantId;
      scopes = code.scopes;
    } else if (body.grant_type === 'refresh_token') {
      const old = await this.prisma.smartToken.findUnique({
        where: { tokenHash: sha256(body.refresh_token ?? '') },
        include: { grant: true },
      });
      if (!old || old.kind !== 'REFRESH' || old.grant.appId !== app.id)
        throw invalid('refresh token 無效');
      if (old.revokedAt) {
        // 輪替後舊的 refresh token 又被使用：視為外洩
        if (!old.grant.revokedAt) await this.revokeGrantTokens(old.grantId);
        throw invalid('refresh token 已失效');
      }
      if (old.expiresAt < new Date() || old.grant.revokedAt) throw invalid('授權已過期或撤銷');
      const { count } = await this.prisma.smartToken.updateMany({
        where: { tokenHash: old.tokenHash, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (count === 0) throw invalid('refresh token 已失效');
      grantId = old.grantId;
      // 可以縮小範圍，不能擴大
      scopes = body.scope
        ? old.scopes.filter((s) => body.scope!.split(/\s+/).includes(s))
        : old.scopes;
    } else {
      throw new OAuthError('unsupported_grant_type', '只支援 authorization_code 與 refresh_token');
    }

    const grant = await this.prisma.smartGrant.findUniqueOrThrow({ where: { id: grantId } });
    const access = `${SMART_ACCESS_TOKEN_PREFIX}${random()}`;
    const refresh = scopes.includes('offline_access') ? `ybsr_${random()}` : null;
    const now = Date.now();
    await this.prisma.smartToken.createMany({
      data: [
        {
          tokenHash: sha256(access),
          kind: 'ACCESS' as const,
          grantId,
          scopes,
          expiresAt: new Date(now + SMART_ACCESS_TTL_SECONDS * 1000),
        },
        ...(refresh
          ? [
              {
                tokenHash: sha256(refresh),
                kind: 'REFRESH' as const,
                grantId,
                scopes,
                expiresAt: new Date(now + SMART_REFRESH_TTL_DAYS * 86_400_000),
              },
            ]
          : []),
      ],
    });
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: SMART_ACCESS_TTL_SECONDS,
      scope: scopes.join(' '),
      patient: grant.patientId,
      ...(refresh ? { refresh_token: refresh } : {}),
    };
  }

  /** RFC 7009：撤銷 token。不論 token 是否存在都回應成功 */
  async revokeToken(body: Record<string, string | undefined>, basic: string | undefined) {
    const app = await this.client(body, basic);
    const row = await this.prisma.smartToken.findUnique({
      where: { tokenHash: sha256(body.token ?? '') },
      include: { grant: true },
    });
    if (!row || row.grant.appId !== app.id) return;
    // 撤銷 refresh token 代表 App 放棄這次授權：連同 access token 一起撤銷
    if (row.kind === 'REFRESH') await this.revokeGrantTokens(row.grantId);
    else
      await this.prisma.smartToken.update({
        where: { tokenHash: row.tokenHash },
        data: { revokedAt: new Date() },
      });
  }

  // ── 以 access token 呼叫 FHIR ─────────────────────────────────────
  isSmartToken(token: string): boolean {
    return token.startsWith(SMART_ACCESS_TOKEN_PREFIX);
  }

  async authenticate(token: string): Promise<AuthContext | null> {
    if (!this.isSmartToken(token) || token.length > 100) return null;
    const row = await this.prisma.smartToken.findUnique({
      where: { tokenHash: sha256(token) },
      include: {
        grant: {
          include: { app: { include: { createdBy: { include: { memberships: true } } } } },
        },
      },
    });
    if (!row || row.kind !== 'ACCESS' || row.revokedAt || row.expiresAt < new Date()) return null;
    const { grant } = row;
    const { app } = grant;
    if (grant.revokedAt || app.revokedAt || !app.createdBy.isActive) return null;
    const membership = app.createdBy.memberships.find(
      (m) => m.clinicId === app.clinicId && m.isActive,
    );
    if (!membership) return null;

    if (!grant.lastUsedAt || Date.now() - grant.lastUsedAt.getTime() > TOUCH_INTERVAL_MS) {
      await this.prisma.smartGrant.update({
        where: { id: grant.id },
        data: { lastUsedAt: new Date() },
      });
    }
    return {
      sessionId: `smart:${grant.id}`,
      staffId: app.createdById,
      staffName: app.createdBy.name,
      clinicId: app.clinicId,
      role: membership.role,
      // 只依病患核准的範圍：不含完整身分證字號、醫師欄位與任何寫入
      permissions: new Set(smartPermissions(smartResourcesOf(row.scopes))),
      mfaEnabled: true,
      smart: {
        appId: app.id,
        appName: app.name,
        grantId: grant.id,
        patientId: grant.patientId,
        scopes: row.scopes,
      },
    };
  }

  // ── 病患：管理已授權的 App ────────────────────────────────────────
  async grants(patient: PatientAuth): Promise<SmartGrantItem[]> {
    const patientId = boundPatientId(patient);
    const rows = await this.prisma.smartGrant.findMany({
      where: {
        clinicId: patient.clinicId,
        patientId,
        revokedAt: null,
        app: { revokedAt: null },
      },
      include: { app: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((g) => ({
      id: g.id,
      appName: g.app.name,
      resources: smartResourcesOf(g.scopes),
      offline: g.scopes.includes('offline_access'),
      createdAt: g.createdAt.toISOString(),
      lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
    }));
  }

  async revokeGrant(patient: PatientAuth, id: string, meta: RequestMeta): Promise<void> {
    const patientId = boundPatientId(patient);
    const grant = await this.prisma.smartGrant.findFirst({
      where: { id, clinicId: patient.clinicId, patientId },
      include: { app: { select: { id: true, name: true } } },
    });
    if (!grant) throw new NotFoundException();
    if (grant.revokedAt) return;
    await this.prisma.$transaction([
      this.prisma.smartGrant.update({ where: { id }, data: { revokedAt: new Date() } }),
      this.prisma.smartToken.updateMany({
        where: { grantId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
    await this.audit.record({
      clinicId: patient.clinicId,
      actorPatientId: patientId,
      action: 'smart.grant.revoke',
      outcome: 'SUCCESS',
      patientId,
      resourceType: 'SmartApp',
      resourceId: grant.app.id,
      metadata: { smartApp: { id: grant.app.id, name: grant.app.name } },
      meta,
    });
  }
}
