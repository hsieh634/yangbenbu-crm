import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyRequest } from 'fastify';
import { assertFieldKeys } from '@yangbenbu/db';
import type { ProblemDetails } from '@yangbenbu/shared';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { allowedOrigins } from './config/env';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const FHIR_PATH = /^\/api\/v1\/fhir(\/|$)/;
const SMART_TOKEN_PATH = /^\/api\/v1\/smart\/(token|revoke)$/;

/** main.ts 與測試共用的應用程式設定 */
export async function createApp(
  options: { logger?: boolean } = {},
): Promise<NestFastifyApplication> {
  assertFieldKeys();
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    // bodyLimit：HIS 病患名單 CSV 匯入（最多 2000 筆）需要比預設 1 MiB 稍大
    new FastifyAdapter({ trustProxy: true, bodyLimit: 4 * 1024 * 1024 }),
    {
      bufferLogs: true,
      logger: options.logger === false ? false : undefined,
      // LINE webhook 需要原始內容驗證簽章
      rawBody: true,
    },
  );
  if (options.logger !== false) app.useLogger(app.get(Logger));

  await app.register(helmet);
  await app.register(cookie);

  // CSRF 防護：Session cookie 已設 SameSite=Strict，寫入請求再檢查 Origin。
  // 允許的情況：
  // 1. 同源：Origin 的主機等於這次請求的主機。前端經由 Next.js 轉發時，原本的主機放在 x-forwarded-host。
  //    跨站網頁無法偽造這兩個標頭，因此可安全判斷（與 Next.js Server Actions 的檢查方式相同）。
  //    換 port、換網域、透過預覽服務開啟都適用，不必逐一設定。
  // 2. 明確列在 WEB_ORIGIN 的來源（前端與 API 分屬不同網域時）。
  // 沒有 Origin 的是非瀏覽器用戶端，不受 CSRF 影響。
  const origins = new Set(allowedOrigins());
  const isAllowed = (origin: string, req: FastifyRequest) => {
    if (origins.has(origin)) return true;
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      return false;
    }
    const forwarded = req.headers['x-forwarded-host'];
    const requestHost =
      (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim() ??
      req.headers.host;
    return !!requestHost && originHost === requestHost;
  };
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', async (req, reply) => {
      const origin = req.headers.origin;
      const path = req.url.split('?')[0] ?? '';

      // SMART on FHIR：第三方 App（含純前端 App）以 Bearer token 跨網域呼叫 FHIR 與 token 端點。
      // 不帶 cookie（不設 Allow-Credentials），員工 Session 無法被跨站使用。
      const cors = FHIR_PATH.test(path) || SMART_TOKEN_PATH.test(path);
      if (cors && origin) {
        void reply
          .header('access-control-allow-origin', '*')
          .header(
            'access-control-expose-headers',
            'content-location, location, x-progress, retry-after, www-authenticate',
          )
          .header('cross-origin-resource-policy', 'cross-origin');
        if (req.method === 'OPTIONS') {
          return reply
            .code(204)
            .header('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
            .header('access-control-allow-headers', 'authorization, content-type, accept, prefer')
            .header('access-control-max-age', '600')
            .send();
        }
      }
      // token／revoke 端點以用戶端憑證或 PKCE 驗證，本來就給其他網域的 App 呼叫，不做 Origin 檢查
      if (SMART_TOKEN_PATH.test(path)) return;

      if (UNSAFE_METHODS.has(req.method) && origin && !isAllowed(origin, req)) {
        const problem: ProblemDetails = {
          type: 'about:blank',
          title: '沒有權限',
          status: 403,
          code: 'BAD_ORIGIN',
          detail: '不允許的請求來源',
        };
        return reply.code(403).header('content-type', 'application/problem+json').send(problem);
      }
    });

  // FHIR 寫入 API 的標準內容類型
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addContentTypeParser(
    'application/fhir+json',
    { parseAs: 'string' },
    fastify.getDefaultJsonParser('error', 'error'),
  );

  app.setGlobalPrefix('api/v1');
  app.enableShutdownHooks();
  return app;
}
