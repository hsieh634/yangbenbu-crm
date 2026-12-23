import { z } from 'zod';
import { ALL_PERMISSIONS, type Permission, ROLE_PERMISSIONS } from './permissions';
import { ROLES, type Role } from './roles';

/**
 * 管理者自訂角色：以一個內建角色為基礎，增減權限。
 *
 * 規則（後端建立、修改、認證時都會檢查）：
 * - 「管理員工帳號」只屬於內建管理者：持有者可以變更任何人的角色，放進自訂角色等於能自行提權
 * - 臨床判斷（醫師欄位、調理方案、健康數據）只能從基礎角色保留，不能加給其他職務
 * - 診所設定、介接金鑰、稽核、匯入匯出只能從管理者基礎角色保留
 * - 其他權限（例如報表、療程、身分證字號）可依診所分工自由增減
 */
export const CUSTOM_ROLE_MAX = 20;
export const CUSTOM_ROLE_NAME_MAX = 20;

/** 不能出現在自訂角色 */
export const ADMIN_ONLY_PERMISSIONS: readonly Permission[] = ['staff:manage'];

/** 只能從基礎角色保留，不能額外加上 */
export const BASE_ONLY_PERMISSIONS: readonly Permission[] = [
  // 臨床判斷
  'visit:write_clinical',
  'care_plan:write',
  'care_plan:write_lifestyle',
  'health:write',
  'patient:write_medical',
  // 管理
  'settings:manage',
  'integration:manage',
  'audit:read',
  'data:export',
  'data:import',
  'his:write',
];

/** 以 base 為基礎時可以勾選的權限 */
export function customRoleAllowedPermissions(base: Role): Permission[] {
  const own = new Set<Permission>(ROLE_PERMISSIONS[base]);
  return ALL_PERMISSIONS.filter(
    (p) =>
      !ADMIN_ONLY_PERMISSIONS.includes(p) && (own.has(p) || !BASE_ONLY_PERMISSIONS.includes(p)),
  );
}

/** 不符合規則的權限（空陣列代表都可以） */
export function disallowedCustomPermissions(base: Role, permissions: readonly string[]): string[] {
  const allowed = new Set<string>(customRoleAllowedPermissions(base));
  return permissions.filter((p) => !allowed.has(p));
}

/**
 * 實際生效的權限。自訂角色的權限在認證時再過濾一次：日後規則收緊或權限更名時，
 * 舊資料中不再允許的權限會自動失效，不需要先修資料。
 */
export function effectivePermissions(
  role: Role,
  custom?: { baseRole: Role; permissions: readonly string[] } | null,
): Permission[] {
  if (!custom) return [...ROLE_PERMISSIONS[role]];
  const allowed = new Set<string>(customRoleAllowedPermissions(custom.baseRole));
  return ALL_PERMISSIONS.filter((p) => allowed.has(p) && custom.permissions.includes(p));
}

/** 權限分組（畫面上的勾選清單） */
export const PERMISSION_GROUPS: { label: string; permissions: Permission[] }[] = [
  {
    label: '看板與病患',
    permissions: [
      'board:read',
      'board:update',
      'patient:read',
      'patient:write',
      'patient:delete',
      'patient:read_contact',
      'patient:read_medical',
      'patient:write_medical',
      'patient:read_national_id',
    ],
  },
  {
    label: '預約與就診',
    permissions: [
      'appointment:read',
      'appointment:write',
      'visit:read',
      'visit:write_clinical',
      'visit:write_services',
    ],
  },
  {
    label: '健康管理',
    permissions: [
      'questionnaire:assign',
      'health:read',
      'health:write',
      'care_plan:read',
      'care_plan:write',
      'care_plan:write_lifestyle',
      'follow_up:read',
      'follow_up:write',
    ],
  },
  {
    label: '療程與領藥',
    permissions: [
      'package:read',
      'package:deduct',
      'package:manage',
      'medication:read',
      'medication:write',
    ],
  },
  {
    label: '報表與管理',
    permissions: [
      'report:read',
      'settings:manage',
      'audit:read',
      'data:export',
      'data:import',
      'his:write',
      'integration:manage',
      'staff:manage',
    ],
  },
];

const roleSchema = z.enum(ROLES);

export const customRoleInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '請輸入角色名稱')
    .max(CUSTOM_ROLE_NAME_MAX, `角色名稱最多 ${CUSTOM_ROLE_NAME_MAX} 字`),
  description: z.string().trim().max(100, '說明最多 100 字').optional().default(''),
  baseRole: roleSchema,
  permissions: z
    .array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]]))
    .min(1, '至少選擇一項權限'),
});
export type CustomRoleInput = z.input<typeof customRoleInputSchema>;

/** 變更員工角色：內建角色，或自訂角色（customRoleId） */
export const staffRoleUpdateSchema = z.union([
  z.object({ customRoleId: z.uuid('格式不正確') }),
  z.object({ role: roleSchema }),
]);
export type StaffRoleUpdate = z.output<typeof staffRoleUpdateSchema>;

export interface CustomRoleItem {
  id: string;
  name: string;
  description: string | null;
  baseRole: Role;
  permissions: Permission[];
  memberCount: number;
  updatedAt: string;
}

/** 角色清單（內建＋自訂），員工頁的角色選單與權限對照用 */
export interface RoleCatalog {
  builtIn: { role: Role; permissions: Permission[]; memberCount: number }[];
  custom: CustomRoleItem[];
  /** 示範站：角色變更多久後自動還原（分鐘）；正式環境為 null */
  demoResetMinutes: number | null;
}

/** 示範站：員工角色變更後自動還原的時間 */
export const DEMO_ROLE_RESET_MINUTES = 60;
