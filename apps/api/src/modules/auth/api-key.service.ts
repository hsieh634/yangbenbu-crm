import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { API_KEY_PERMISSIONS, API_KEY_PREFIX } from '@yangbenbu/shared';
import type { AuthContext } from '../../common/auth-context';
import { PrismaService } from '../../common/prisma.service';

const hashKey = (key: string) => createHash('sha256').update(key).digest('base64url');
/** lastUsedAt 最多每分鐘更新一次 */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * 介接 API 金鑰。
 * - 金鑰只在建立時顯示一次，資料庫只存 SHA-256 雜湊
 * - 權限固定為唯讀（API_KEY_PERMISSIONS），不含完整身分證字號與醫師欄位
 * - 建立金鑰的管理者離職（帳號或診所職務停用）時，金鑰一併失效
 */
@Injectable()
export class ApiKeyService {
  constructor(private readonly prisma: PrismaService) {}

  generate(): { key: string; prefix: string; keyHash: string } {
    const key = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    return { key, prefix: key.slice(0, API_KEY_PREFIX.length + 6), keyHash: hashKey(key) };
  }

  async authenticate(key: string): Promise<AuthContext | null> {
    if (!key.startsWith(API_KEY_PREFIX) || key.length > 100) return null;
    const row = await this.prisma.apiKey.findUnique({
      where: { keyHash: hashKey(key) },
      include: { createdBy: { include: { memberships: true } } },
    });
    if (!row || row.revokedAt) return null;
    const membership = row.createdBy.memberships.find(
      (m) => m.clinicId === row.clinicId && m.isActive,
    );
    if (!row.createdBy.isActive || !membership) return null;

    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > TOUCH_INTERVAL_MS) {
      await this.prisma.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } });
    }
    return {
      sessionId: `api-key:${row.id}`,
      staffId: row.createdById,
      staffName: row.createdBy.name,
      clinicId: row.clinicId,
      role: membership.role,
      permissions: new Set(API_KEY_PERMISSIONS),
      mfaEnabled: true,
      apiKey: { id: row.id, name: row.name },
    };
  }
}
