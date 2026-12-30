import { createHmac } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { checkRlsEnforced } from './tenant';

/** 應用程式使用的受限角色：不是超級使用者，也沒有 BYPASSRLS */
export const APP_ROLE = 'yangbenbu_app';

/**
 * 整理代管資料庫（Neon 等）給的連線字串：
 * - 改用直連：連線池不支援 LISTEN/NOTIFY（看板即時同步）與 migration 的 advisory lock
 * - 資料庫休眠後第一次連線較慢，放寬逾時
 */
export function normalizeDatabaseUrl(raw: string): string {
  // 後台可能連同 psql 指令一起複製：psql 'postgresql://…'
  const match = /postgres(?:ql)?:\/\/[^\s'"]+/.exec(raw);
  if (!match) throw new Error('資料庫連線字串格式不正確，應以 postgresql:// 開頭');
  const url = new URL(match[0]);
  url.hostname = url.hostname.replace(/^([^.]+)-pooler\./, '$1.');
  url.searchParams.delete('channel_binding');
  if (!url.searchParams.has('connect_timeout')) url.searchParams.set('connect_timeout', '15');
  return url.toString();
}

/**
 * 回傳可以安全使用的連線字串。
 *
 * 代管服務的預設角色常具有 BYPASSRLS，會讓各診所的資料隔離失效。
 * 遇到這種角色時，用它建立受限角色並授權，之後一律以受限角色連線。
 * 受限角色的密碼由 secret 推導，不需要另外保存；可重複執行。
 */
export async function ensureAppDatabaseUrl(raw: string, secret: string): Promise<string> {
  const ownerUrl = normalizeDatabaseUrl(raw);
  const owner = new PrismaClient({ datasourceUrl: ownerUrl, log: [] });
  const password = createHmac('sha256', secret).update('app-db-role').digest('hex');
  try {
    if ((await checkRlsEnforced(owner)).ok) return ownerUrl;

    const [info] = await owner.$queryRaw<{ db: string; exists: boolean }[]>`
      SELECT quote_ident(current_database()) AS db,
             EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${APP_ROLE}) AS exists`;
    const db = info!.db;
    // 角色名稱是常數、密碼是十六進位字串、資料庫名稱已由 quote_ident 處理
    for (const sql of [
      `${info!.exists ? 'ALTER' : 'CREATE'} ROLE ${APP_ROLE} LOGIN PASSWORD '${password}'`,
      `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${db} TO ${APP_ROLE}`,
      `GRANT USAGE, CREATE ON SCHEMA public TO ${APP_ROLE}`,
    ]) {
      await owner.$executeRawUnsafe(sql);
    }
  } finally {
    await owner.$disconnect();
  }

  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = password;
  const app = new PrismaClient({ datasourceUrl: url.toString(), log: [] });
  try {
    const { ok, role } = await checkRlsEnforced(app);
    if (!ok) throw new Error(`資料庫角色 ${role} 仍可繞過 RLS`);
  } finally {
    await app.$disconnect();
  }
  return url.toString();
}
