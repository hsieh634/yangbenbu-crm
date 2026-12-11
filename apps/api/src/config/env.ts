import { API_KEY_RATE_LIMIT_PER_MINUTE, LOGIN_RATE_LIMIT } from '@yangbenbu/shared';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  API_PORT: z.coerce.number().int().default(4100),
  WEB_ORIGIN: z.string().default('http://localhost:3100'),
  REQUIRE_MFA: bool,
  COOKIE_SECURE: bool,
  /** 閒置多久自動登出（分鐘） */
  SESSION_IDLE_MINUTES: z.coerce.number().int().positive().default(30),
  /** Session 最長有效時間（小時），閒置未逾時也必須重新登入 */
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().positive().default(12),
  /** 對外網址（LINE 訊息中的連結；設定 LIFF 後改用 liff.line.me 網址） */
  PUBLIC_APP_URL: z.string().default('http://localhost:3100'),
  /** 公開示範站：停用會影響其他訪客的操作（例如替示範帳號啟用兩步驟驗證） */
  DEMO_MODE: bool,
  /** 登入 API：同一個 IP 每 15 分鐘最多嘗試次數 */
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(LOGIN_RATE_LIMIT.max),
  /** 每把介接 API 金鑰每分鐘可呼叫次數 */
  API_KEY_RATE_LIMIT_PER_MINUTE: z.coerce
    .number()
    .int()
    .positive()
    .default(API_KEY_RATE_LIMIT_PER_MINUTE),
  /** 寄送安全告警 Email（smtp://帳號:密碼@主機:587 或 smtps://...:465）；未設定時 Email 通知會略過 */
  SMTP_URL: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;
export function env(): Env {
  cached ??= envSchema.parse({
    ...process.env,
    // Render 會自動提供服務網址，公開示範站不必另外設定
    PUBLIC_APP_URL: process.env.PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL,
  });
  return cached;
}

/** 測試用：環境變數改變後重新讀取 */
export function resetEnvCache(): void {
  cached = undefined;
}

export function allowedOrigins(): string[] {
  return env()
    .WEB_ORIGIN.split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}
