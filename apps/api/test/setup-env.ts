import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { inject } from 'vitest';

const rootEnv = resolve(__dirname, '../../../.env');
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);
// 使用 global-setup 建立的暫時資料庫
process.env.DATABASE_URL = inject('databaseUrl');
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.WEB_ORIGIN = 'http://localhost:3100';
// 本機 .env 可能開著示範模式；測試以正式環境的行為為準，示範模式另有專門測試
process.env.DEMO_MODE = 'false';
// 整合測試會從同一個 IP 登入很多次；速率限制另有專門測試
process.env.LOGIN_RATE_LIMIT_MAX ??= '100000';
