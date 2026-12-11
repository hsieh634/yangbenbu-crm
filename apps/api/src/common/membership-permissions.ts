import { effectivePermissions, type Permission, ROLE_LABELS, type Role } from '@yangbenbu/shared';

/** 讀取員工職務時一併取得自訂角色（計算實際權限用） */
export const CUSTOM_ROLE_SELECT = {
  customRole: { select: { id: true, name: true, baseRole: true, permissions: true } },
} as const;

interface MembershipLike {
  role: Role;
  customRole?: { name: string; baseRole: Role; permissions: string[] } | null;
}

/** 員工在這家診所實際擁有的權限：有自訂角色時以自訂角色為準 */
export function membershipPermissions(m: MembershipLike): Permission[] {
  return effectivePermissions(m.role, m.customRole);
}

export function membershipHas(m: MembershipLike, permission: Permission): boolean {
  return membershipPermissions(m).includes(permission);
}

export function membershipRoleName(m: MembershipLike): string {
  return m.customRole?.name ?? ROLE_LABELS[m.role];
}
