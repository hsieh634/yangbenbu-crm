import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@yangbenbu/db';
import {
  CUSTOM_ROLE_MAX,
  type CustomRoleItem,
  type customRoleInputSchema,
  DEMO_ROLE_RESET_MINUTES,
  disallowedCustomPermissions,
  PERMISSIONS,
  type Permission,
  ROLE_LABELS,
  ROLE_PERMISSIONS,
  ROLES,
  type Role,
  type RoleCatalog,
  type StaffRoleUpdate,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CUSTOM_ROLE_SELECT, membershipRoleName } from '../../common/membership-permissions';
import { PrismaService } from '../../common/prisma.service';
import { env } from '../../config/env';
import { AuditService } from '../audit/audit.service';

type RoleInput = z.output<typeof customRoleInputSchema>;

const ACTIVE_MEMBER_COUNT = {
  _count: { select: { memberships: { where: { isActive: true } } } },
} as const;

function toItem(r: {
  id: string;
  name: string;
  description: string | null;
  baseRole: Role;
  permissions: string[];
  updatedAt: Date;
  _count: { memberships: number };
}): CustomRoleItem {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    baseRole: r.baseRole,
    permissions: (Object.keys(PERMISSIONS) as Permission[]).filter((p) =>
      r.permissions.includes(p),
    ),
    memberCount: r._count.memberships,
    updatedAt: r.updatedAt.toISOString(),
  };
}

/** 相對於基礎角色增加與移除的權限（稽核用） */
function diffFromBase(base: Role, permissions: readonly string[]) {
  const own = ROLE_PERMISSIONS[base] as readonly string[];
  return {
    added: permissions.filter((p) => !own.includes(p)),
    removed: own.filter((p) => !permissions.includes(p)),
  };
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
}

function nameConflict(name: string) {
  return new ConflictException({ code: 'ROLE_NAME_TAKEN', message: `已經有名為「${name}」的角色` });
}

@Injectable()
export class RolesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async catalog(clinicId: string): Promise<RoleCatalog> {
    const [counts, custom] = await Promise.all([
      this.prisma.clinicMembership.groupBy({
        by: ['role'],
        where: { clinicId, customRoleId: null, isActive: true },
        _count: true,
      }),
      this.prisma.customRole.findMany({
        where: { clinicId },
        include: ACTIVE_MEMBER_COUNT,
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    return {
      builtIn: ROLES.map((role) => ({
        role,
        permissions: [...ROLE_PERMISSIONS[role]],
        memberCount: counts.find((c) => c.role === role)?._count ?? 0,
      })),
      custom: custom.map(toItem),
      demoResetMinutes: env().DEMO_MODE ? DEMO_ROLE_RESET_MINUTES : null,
    };
  }

  private assertAllowed(input: RoleInput) {
    const bad = disallowedCustomPermissions(input.baseRole, input.permissions);
    if (bad.length > 0) {
      throw new BadRequestException({
        code: 'PERMISSION_NOT_ALLOWED',
        message: `以「${ROLE_LABELS[input.baseRole]}」為基礎的角色不能加上：${bad
          .map((p) => PERMISSIONS[p as Permission] ?? p)
          .join('、')}`,
      });
    }
  }

  async create(auth: AuthContext, input: RoleInput, meta: RequestMeta): Promise<CustomRoleItem> {
    this.assertAllowed(input);
    const count = await this.prisma.customRole.count({ where: { clinicId: auth.clinicId } });
    if (count >= CUSTOM_ROLE_MAX) {
      throw new ConflictException({
        code: 'TOO_MANY_ROLES',
        message: `每家診所最多 ${CUSTOM_ROLE_MAX} 個自訂角色`,
      });
    }
    try {
      return await this.prisma.tenant(auth.clinicId, async (tx) => {
        const row = await tx.customRole.create({
          data: {
            clinicId: auth.clinicId,
            name: input.name,
            description: input.description || null,
            baseRole: input.baseRole,
            permissions: input.permissions,
            createdById: auth.staffId,
          },
          include: ACTIVE_MEMBER_COUNT,
        });
        await this.audit.log(tx, auth, meta, 'role.custom.create', {
          resourceType: 'CustomRole',
          resourceId: row.id,
          metadata: {
            name: row.name,
            baseRole: row.baseRole,
            ...diffFromBase(row.baseRole, row.permissions),
          },
        });
        return toItem(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw nameConflict(input.name);
      throw e;
    }
  }

  async update(
    auth: AuthContext,
    id: string,
    input: RoleInput,
    meta: RequestMeta,
  ): Promise<CustomRoleItem> {
    this.assertAllowed(input);
    try {
      return await this.prisma.tenant(auth.clinicId, async (tx) => {
        const before = await tx.customRole.findFirst({ where: { id, clinicId: auth.clinicId } });
        if (!before) throw new NotFoundException();
        const row = await tx.customRole.update({
          where: { id },
          data: {
            name: input.name,
            description: input.description || null,
            baseRole: input.baseRole,
            permissions: input.permissions,
          },
          include: ACTIVE_MEMBER_COUNT,
        });
        // 基礎角色決定報表範圍、交接對象等職務行為：成員的內建角色欄位跟著更新
        if (before.baseRole !== row.baseRole) {
          await tx.clinicMembership.updateMany({
            where: { clinicId: auth.clinicId, customRoleId: id },
            data: { role: row.baseRole },
          });
        }
        await this.audit.log(tx, auth, meta, 'role.custom.update', {
          resourceType: 'CustomRole',
          resourceId: id,
          metadata: {
            name: { before: before.name, after: row.name },
            baseRole: { before: before.baseRole, after: row.baseRole },
            granted: row.permissions.filter((p) => !before.permissions.includes(p)),
            revoked: before.permissions.filter((p) => !row.permissions.includes(p)),
            members: row._count.memberships,
          },
        });
        return toItem(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw nameConflict(input.name);
      throw e;
    }
  }

  async remove(auth: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    await this.prisma.tenant(auth.clinicId, async (tx) => {
      const row = await tx.customRole.findFirst({
        where: { id, clinicId: auth.clinicId },
        include: { _count: { select: { memberships: true } } },
      });
      if (!row) throw new NotFoundException();
      if (row._count.memberships > 0) {
        throw new ConflictException({
          code: 'ROLE_IN_USE',
          message: `還有 ${row._count.memberships} 位員工使用這個角色，請先變更他們的角色`,
        });
      }
      await tx.customRole.delete({ where: { id } });
      await this.audit.log(tx, auth, meta, 'role.custom.delete', {
        resourceType: 'CustomRole',
        resourceId: id,
        metadata: { name: row.name, baseRole: row.baseRole },
      });
    });
  }

  /**
   * 變更員工角色。
   * - 不能變更自己的角色（避免誤把自己降級而無法復原）
   * - 診所至少要保留一位啟用中的內建管理者（只有內建管理者能管理員工與角色）
   * 權限在每次請求時重新計算，變更立即生效，不需要對方重新登入。
   */
  async assign(
    auth: AuthContext,
    staffId: string,
    input: StaffRoleUpdate,
    meta: RequestMeta,
  ): Promise<void> {
    if (staffId === auth.staffId) {
      throw new BadRequestException({
        code: 'CANNOT_CHANGE_OWN_ROLE',
        message: '不能變更自己的角色，請由其他管理者處理',
      });
    }
    await this.prisma.tenant(auth.clinicId, async (tx) => {
      // 鎖住診所，避免兩位管理者同時把彼此降級而沒有任何管理者
      await tx.$queryRaw`SELECT id FROM clinic WHERE id = ${auth.clinicId}::uuid FOR UPDATE`;
      const m = await tx.clinicMembership.findUnique({
        where: { clinicId_staffId: { clinicId: auth.clinicId, staffId } },
        include: CUSTOM_ROLE_SELECT,
      });
      if (!m) throw new NotFoundException();

      let role: Role;
      let customRoleId: string | null = null;
      let after: string;
      if ('customRoleId' in input) {
        const custom = await tx.customRole.findFirst({
          where: { id: input.customRoleId, clinicId: auth.clinicId },
        });
        if (!custom) {
          throw new BadRequestException({ code: 'ROLE_NOT_FOUND', message: '找不到這個角色' });
        }
        role = custom.baseRole;
        customRoleId = custom.id;
        after = custom.name;
      } else {
        role = input.role;
        after = ROLE_LABELS[role];
      }

      const wasAdmin = m.role === 'ADMIN' && !m.customRoleId;
      const staysAdmin = role === 'ADMIN' && !customRoleId;
      if (wasAdmin && !staysAdmin && m.isActive) {
        const others = await tx.clinicMembership.count({
          where: {
            clinicId: auth.clinicId,
            staffId: { not: staffId },
            role: 'ADMIN',
            customRoleId: null,
            isActive: true,
            staff: { isActive: true },
          },
        });
        if (others === 0) {
          throw new ConflictException({ code: 'LAST_ADMIN', message: '診所至少要保留一位管理者' });
        }
      }
      if (m.role === role && m.customRoleId === customRoleId) return;

      await tx.clinicMembership.update({
        where: { id: m.id },
        data: { role, customRoleId, roleUpdatedAt: new Date() },
      });
      await this.audit.log(tx, auth, meta, 'staff.role.update', {
        resourceType: 'Staff',
        resourceId: staffId,
        metadata: { before: membershipRoleName(m), after },
      });
    });
  }
}
