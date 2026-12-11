import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  customRoleAllowedPermissions,
  disallowedCustomPermissions,
  effectivePermissions,
  PERMISSION_GROUPS,
  ROLE_PERMISSIONS,
  ROLES,
} from '../src';

describe('自訂角色規則', () => {
  it('權限分組涵蓋所有權限且不重複', () => {
    const grouped = PERMISSION_GROUPS.flatMap((g) => g.permissions);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...grouped].sort()).toEqual([...ALL_PERMISSIONS].sort());
  });

  it('任何基礎角色都不能包含管理員工帳號', () => {
    for (const r of ROLES) expect(customRoleAllowedPermissions(r)).not.toContain('staff:manage');
  });

  it('基礎角色原有的權限（管理員工帳號除外）都可以保留', () => {
    for (const r of ROLES) {
      const allowed = customRoleAllowedPermissions(r);
      for (const p of ROLE_PERMISSIONS[r]) if (p !== 'staff:manage') expect(allowed).toContain(p);
    }
  });

  it('臨床與管理權限不能加給其他職務，一般權限可以', () => {
    expect(
      disallowedCustomPermissions('FRONT_DESK', ['visit:write_clinical', 'report:read']),
    ).toEqual(['visit:write_clinical']);
    expect(disallowedCustomPermissions('DOCTOR', ['audit:read', 'package:manage'])).toEqual([
      'audit:read',
    ]);
    expect(disallowedCustomPermissions('ADMIN', ['care_plan:write'])).toEqual(['care_plan:write']);
    expect(disallowedCustomPermissions('HEALTH_MANAGER', ['health:write'])).toEqual([]);
  });

  it('生效權限：沒有自訂角色時與內建相同；自訂角色中不再允許的權限自動失效', () => {
    expect(effectivePermissions('DOCTOR')).toEqual([...ROLE_PERMISSIONS.DOCTOR]);
    expect(
      effectivePermissions('FRONT_DESK', {
        baseRole: 'FRONT_DESK',
        permissions: ['board:read', 'staff:manage', 'audit:read', 'not:real'],
      }),
    ).toEqual(['board:read']);
  });
});
