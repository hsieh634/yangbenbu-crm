import { createHash, randomBytes } from 'node:crypto';
import { BlockList, isIPv4, isIPv6 } from 'node:net';
import { Injectable } from '@nestjs/common';
import {
  API_KEY_PREFIX,
  API_KEY_SCOPE_PERMISSIONS,
  API_KEY_SCOPES,
  type ApiKeyScope,
  type Permission,
} from '@yangbenbu/shared';
import type { AuthContext } from '../../common/auth-context';
import { CUSTOM_ROLE_SELECT, membershipPermissions } from '../../common/membership-permissions';
import { PrismaService } from '../../common/prisma.service';

/** IPv4-mapped IPv6（::ffff:203.0.113.10）視為 IPv4 */
export function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  return mapped ?? ip;
}

/** 來源 IP 是否在允許清單內（清單為空代表不限制） */
export function ipAllowed(ip: string | null | undefined, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  const addr = normalizeIp(ip);
  if (!addr) return false;
  const type = isIPv4(addr) ? 'ipv4' : isIPv6(addr) ? 'ipv6' : null;
  if (!type) return false;
  const list = new BlockList();
  for (const entry of allowed) {
    const [net, prefix] = entry.split('/');
    const netType = isIPv4(net!) ? 'ipv4' : 'ipv6';
    if (prefix === undefined) list.addAddress(net!, netType);
    else list.addSubnet(net!, Number(prefix), netType);
  }
  return list.check(addr, type);
}

export type ApiKeyAuthResult =
  | { ok: true; auth: AuthContext }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'ip_not_allowed'; auth: AuthContext; ip: string | null };

const hashKey = (key: string) => createHash('sha256').update(key).digest('base64url');
/** lastUsedAt 最多每分鐘更新一次 */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * 介接 API 金鑰。
 * - 金鑰只在建立時顯示一次，資料庫只存 SHA-256 雜湊
 * - 權限依建立時勾選的範圍：FHIR 唯讀（不含完整身分證字號與醫師欄位）、HIS 資料匯入；
 *   再與建立者目前的角色權限取交集（建立者被降權，金鑰也跟著降）
 * - 建立金鑰的管理者離職（帳號或診所職務停用）時，金鑰一併失效
 */
@Injectable()
export class ApiKeyService {
  constructor(private readonly prisma: PrismaService) {}

  generate(): { key: string; prefix: string; keyHash: string } {
    const key = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    return { key, prefix: key.slice(0, API_KEY_PREFIX.length + 6), keyHash: hashKey(key) };
  }

  async authenticate(key: string, ip: string | null): Promise<ApiKeyAuthResult> {
    const invalid = { ok: false, reason: 'invalid' } as const;
    if (!key.startsWith(API_KEY_PREFIX) || key.length > 100) return invalid;
    const row = await this.prisma.apiKey.findUnique({
      where: { keyHash: hashKey(key) },
      include: { createdBy: { include: { memberships: { include: CUSTOM_ROLE_SELECT } } } },
    });
    if (!row || row.revokedAt) return invalid;
    const membership = row.createdBy.memberships.find(
      (m) => m.clinicId === row.clinicId && m.isActive,
    );
    if (!row.createdBy.isActive || !membership) return invalid;

    const scopes = row.scopes.filter((s): s is ApiKeyScope =>
      (API_KEY_SCOPES as readonly string[]).includes(s),
    );
    const rolePermissions = new Set<Permission>(membershipPermissions(membership));
    const permissions = new Set(
      scopes.flatMap((s) => API_KEY_SCOPE_PERMISSIONS[s]).filter((p) => rolePermissions.has(p)),
    );
    const auth: AuthContext = {
      sessionId: `api-key:${row.id}`,
      staffId: row.createdById,
      staffName: row.createdBy.name,
      clinicId: row.clinicId,
      role: membership.role,
      permissions,
      mfaEnabled: true,
      apiKey: { id: row.id, name: row.name, scopes },
    };
    if (!ipAllowed(ip, row.allowedIps)) {
      return { ok: false, reason: 'ip_not_allowed', auth, ip: normalizeIp(ip) };
    }

    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > TOUCH_INTERVAL_MS) {
      await this.prisma.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } });
    }
    return { ok: true, auth };
  }
}
