'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type CustomRoleItem,
  ROLE_LABELS,
  type Role,
  type RoleCatalog,
  type StaffMember,
} from '@yangbenbu/shared';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { RequirePermission } from '@/components/shell/guards';
import { ROLES_KEY, RoleDialog, errorText } from '@/components/staff/role-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, PageHeader, Skeleton } from '@/components/ui/feedback';
import { Select } from '@/components/ui/form';
import { Table, Td, Th } from '@/components/ui/table';
import { useToast } from '@/components/ui/toast';
import { api } from '@/lib/api';
import { useMe } from '@/lib/auth';
import { formatDateTime } from '@/lib/utils';

const STAFF_KEY = ['staff', 'list'] as const;

function roleValue(s: StaffMember) {
  return s.customRole ? `custom:${s.customRole.id}` : `role:${s.role}`;
}

function RoleSelect({
  staff,
  catalog,
  disabled,
}: {
  staff: StaffMember;
  catalog: RoleCatalog;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const change = useMutation({
    mutationFn: (value: string) => {
      const [kind, id] = value.split(':') as [string, string];
      return api(`/staff/${staff.id}/role`, {
        method: 'PATCH',
        json: kind === 'custom' ? { customRoleId: id } : { role: id },
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['staff'] });
      toast(`已變更${staff.name}的角色，立即生效`);
    },
    onError: (e) => toast(errorText(e) ?? '變更失敗', 'error'),
  });
  return (
    <Select
      aria-label={`${staff.name}的角色`}
      className="h-9 max-w-44"
      value={roleValue(staff)}
      disabled={disabled || change.isPending}
      onChange={(e) => change.mutate(e.target.value)}
    >
      <optgroup label="內建角色">
        {catalog.builtIn.map((r) => (
          <option key={r.role} value={`role:${r.role}`}>
            {ROLE_LABELS[r.role]}
          </option>
        ))}
      </optgroup>
      {catalog.custom.length > 0 && (
        <optgroup label="自訂角色">
          {catalog.custom.map((r) => (
            <option key={r.id} value={`custom:${r.id}`}>
              {r.name}
            </option>
          ))}
        </optgroup>
      )}
    </Select>
  );
}

function StaffTable({ catalog }: { catalog: RoleCatalog | undefined }) {
  const { data: me } = useMe();
  const { data, isPending, error } = useQuery({
    queryKey: STAFF_KEY,
    queryFn: () => api<StaffMember[]>('/staff'),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>員工</CardTitle>
      </CardHeader>
      {error && <Alert className="m-4">{error.message}</Alert>}
      <Table>
        <thead>
          <tr>
            <Th>姓名</Th>
            <Th>角色</Th>
            <Th className="hidden md:table-cell">Email</Th>
            <Th className="hidden sm:table-cell">兩步驟驗證</Th>
            <Th className="hidden lg:table-cell">最後登入</Th>
          </tr>
        </thead>
        <tbody>
          {isPending && (
            <tr>
              <Td colSpan={5}>
                <Skeleton className="h-5 w-full" />
              </Td>
            </tr>
          )}
          {data?.map((s) => {
            const self = s.id === me?.staff.id;
            return (
              <tr key={s.id}>
                <Td className="font-medium">
                  {s.name}
                  {self && <span className="ml-1 text-xs text-ink-muted">（你）</span>}
                </Td>
                <Td>
                  {catalog && !self ? (
                    <RoleSelect staff={s} catalog={catalog} disabled={!s.isActive} />
                  ) : (
                    <Badge tone="jade">{s.customRole?.name ?? ROLE_LABELS[s.role]}</Badge>
                  )}
                  {s.customRole && (
                    <div className="mt-0.5 text-xs text-ink-muted">
                      以{ROLE_LABELS[s.role]}為基礎
                    </div>
                  )}
                </Td>
                <Td className="hidden text-ink-muted md:table-cell">{s.email}</Td>
                <Td className="hidden sm:table-cell">
                  {s.mfaEnabled ? (
                    <Badge tone="jade">已啟用</Badge>
                  ) : (
                    <Badge tone="ochre">未啟用</Badge>
                  )}
                </Td>
                <Td className="hidden text-ink-muted lg:table-cell">
                  {s.lastLoginAt ? formatDateTime(s.lastLoginAt) : '—'}
                </Td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </Card>
  );
}

function RolesCard({ catalog }: { catalog: RoleCatalog | undefined }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [dialog, setDialog] = useState<{
    role: CustomRoleItem | null;
    base?: Role;
    key: number;
  } | null>(null);
  const remove = useMutation({
    mutationFn: (r: CustomRoleItem) => api(`/staff/roles/${r.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ROLES_KEY });
      toast('已刪除角色');
    },
    onError: (e) => toast(errorText(e) ?? '刪除失敗', 'error'),
  });

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle>角色與權限</CardTitle>
          <p className="mt-1 text-sm text-ink-muted">
            診所有特殊分工時，以內建角色為基礎增減權限。修改後使用中的員工立即套用。
          </p>
        </div>
        <Button size="sm" onClick={() => setDialog({ role: null, key: Date.now() })}>
          <Plus />
          新增角色
        </Button>
      </CardHeader>
      {!catalog ? (
        <CardContent>
          <Skeleton className="h-24 w-full" />
        </CardContent>
      ) : (
        <ul className="divide-y divide-line">
          {catalog.custom.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium">
                  {r.name}
                  <Badge tone="ochre" className="ml-2">
                    自訂
                  </Badge>
                </div>
                <div className="text-sm text-ink-muted">
                  以{ROLE_LABELS[r.baseRole]}為基礎・{r.permissions.length} 項權限・
                  {r.memberCount} 位員工
                  {r.description && `・${r.description}`}
                </div>
              </div>
              <div className="flex gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDialog({ role: r, key: Date.now() })}
                >
                  <Pencil />
                  編輯
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={remove.isPending}
                  onClick={() => {
                    if (window.confirm(`刪除角色「${r.name}」？`)) remove.mutate(r);
                  }}
                >
                  <Trash2 />
                  刪除
                </Button>
              </div>
            </li>
          ))}
          {catalog.builtIn.map((r) => (
            <li key={r.role} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium">
                  {ROLE_LABELS[r.role]}
                  <Badge className="ml-2">內建</Badge>
                </div>
                <div className="text-sm text-ink-muted">
                  {r.permissions.length} 項權限・{r.memberCount} 位員工
                </div>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setDialog({ role: null, base: r.role, key: Date.now() })}
              >
                <Plus />
                以此為基礎新增
              </Button>
            </li>
          ))}
        </ul>
      )}
      {dialog && (
        <RoleDialog
          key={dialog.key}
          open
          role={dialog.role}
          initialBase={dialog.base}
          onClose={() => setDialog(null)}
        />
      )}
    </Card>
  );
}

function StaffAdmin() {
  const { data: catalog, error } = useQuery({
    queryKey: ROLES_KEY,
    queryFn: () => api<RoleCatalog>('/staff/roles'),
  });
  return (
    <>
      <PageHeader
        title="員工帳號"
        description="調整員工角色與自訂角色。權限每次操作時重新檢查，變更後立即生效，不需要對方重新登入。"
      />
      {catalog?.demoResetMinutes && (
        <Alert className="mb-4 bg-ochre-100 text-ochre-700">
          示範站：示範帳號由所有試用者共用，員工角色變更會在 {catalog.demoResetMinutes}{' '}
          分鐘後自動還原；您新增的自訂角色保留 24 小時。
        </Alert>
      )}
      {error && <Alert className="mb-4">{error.message}</Alert>}
      <div className="space-y-6">
        <StaffTable catalog={catalog} />
        <RolesCard catalog={catalog} />
      </div>
    </>
  );
}

export default function StaffPage() {
  return (
    <RequirePermission permission="staff:manage">
      <StaffAdmin />
    </RequirePermission>
  );
}
