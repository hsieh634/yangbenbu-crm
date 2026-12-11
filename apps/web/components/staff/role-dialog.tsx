'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  customRoleAllowedPermissions,
  type CustomRoleItem,
  PERMISSION_GROUPS,
  PERMISSIONS,
  type Permission,
  ROLE_LABELS,
  ROLE_PERMISSIONS,
  ROLES,
  type Role,
} from '@yangbenbu/shared';
import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Select } from '@/components/ui/form';
import { FieldError, Input, Label } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { cn } from '@/lib/utils';

export const ROLES_KEY = ['staff', 'roles'] as const;

export function errorText(err: Error | null): string | undefined {
  if (!err) return undefined;
  return err instanceof ApiError ? (err.problem?.errors?.[0]?.message ?? err.message) : err.message;
}

/** 新增或編輯自訂角色。父層以 key 重新掛載，開啟時帶入目前內容。 */
export function RoleDialog({
  open,
  role,
  initialBase = 'FRONT_DESK',
  onClose,
}: {
  open: boolean;
  /** 編輯時傳入；新增時為 null */
  role: CustomRoleItem | null;
  initialBase?: Role;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [base, setBase] = useState<Role>(role?.baseRole ?? initialBase);
  const [perms, setPerms] = useState<Permission[]>(
    role?.permissions ?? ROLE_PERMISSIONS[initialBase].filter((p) => p !== 'staff:manage'),
  );
  const allowed = useMemo(() => new Set(customRoleAllowedPermissions(base)), [base]);
  const own = new Set<Permission>(ROLE_PERMISSIONS[base]);
  const added = perms.filter((p) => !own.has(p)).length;
  const removed = [...own].filter((p) => p !== 'staff:manage' && !perms.includes(p)).length;

  const save = useMutation({
    mutationFn: () =>
      api<CustomRoleItem>(role ? `/staff/roles/${role.id}` : '/staff/roles', {
        method: role ? 'PUT' : 'POST',
        json: { name, description, baseRole: base, permissions: perms },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['staff'] });
      toast(role ? '已更新角色，使用中的員工立即套用' : '已新增角色');
      onClose();
    },
  });

  function changeBase(next: Role) {
    setBase(next);
    setPerms(ROLE_PERMISSIONS[next].filter((p) => p !== 'staff:manage'));
  }

  function toggle(p: Permission, on: boolean) {
    setPerms((cur) => (on ? [...cur, p] : cur.filter((x) => x !== p)));
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={role ? `編輯角色：${role.name}` : '新增自訂角色'}
      description="以一個內建角色為基礎增減權限。醫師欄位、調理方案等臨床判斷，以及診所設定、稽核等管理權限只能從基礎角色保留，不能加給其他職務。"
      className="max-w-2xl"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending}>
            儲存
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="role-name">角色名稱</Label>
            <Input
              id="role-name"
              value={name}
              maxLength={20}
              placeholder="例如：櫃檯組長"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="role-base">基礎角色</Label>
            <Select
              id="role-base"
              value={base}
              onChange={(e) => changeBase(e.target.value as Role)}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABELS[r]}
                </option>
              ))}
            </Select>
          </div>
        </div>
        <div>
          <Label htmlFor="role-desc">說明（選填）</Label>
          <Input
            id="role-desc"
            value={description}
            maxLength={100}
            placeholder="這個角色負責的工作"
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <p className="text-sm text-ink-muted">
          已選 {perms.length} 項
          {(added > 0 || removed > 0) &&
            `：比${ROLE_LABELS[base]}${added > 0 ? `多 ${added} 項` : ''}${
              added > 0 && removed > 0 ? '、' : ''
            }${removed > 0 ? `少 ${removed} 項` : ''}`}
        </p>
        <div className="space-y-3">
          {PERMISSION_GROUPS.map((g) => (
            <fieldset key={g.label}>
              <legend className="mb-1 text-sm font-semibold text-ink">{g.label}</legend>
              <div className="grid gap-x-4 sm:grid-cols-2">
                {g.permissions.map((p) => {
                  const enabled = allowed.has(p);
                  const extra = enabled && !own.has(p) && perms.includes(p);
                  return (
                    <label
                      key={p}
                      className={cn(
                        'flex min-h-8 items-start gap-2 py-0.5 text-sm',
                        !enabled && 'text-ink-muted/60',
                      )}
                      title={
                        enabled
                          ? undefined
                          : p === 'staff:manage'
                            ? '只有內建管理者可以管理員工與角色'
                            : `只能從基礎角色保留，${ROLE_LABELS[base]}沒有這項權限`
                      }
                    >
                      <input
                        type="checkbox"
                        className="mt-1"
                        disabled={!enabled}
                        checked={enabled && perms.includes(p)}
                        onChange={(e) => toggle(p, e.target.checked)}
                      />
                      <span>
                        {PERMISSIONS[p]}
                        {extra && <span className="ml-1 text-xs text-jade-700">（加上）</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          ))}
        </div>
        <FieldError>{errorText(save.error)}</FieldError>
      </div>
    </Dialog>
  );
}
