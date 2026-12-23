'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  SMART_RESOURCE_LABELS,
  type MeDispense,
  type MePackage,
  type SmartGrantItem,
} from '@yangbenbu/shared';
import { useState } from 'react';
import { PatientHeader, Progress, Section } from '@/components/liff/tab-bar';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { api } from '@/lib/api';
import { useClinicSlug, useProfile, todayInTaipei } from '@/lib/patient';
import { formatDateTime, formatDay } from '@/lib/utils';

/** 病患授權的第三方 App（SMART on FHIR）：可隨時取消 */
function AuthorizedApps() {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<SmartGrantItem | null>(null);
  const grants = useQuery({
    queryKey: ['me', 'smart', 'grants'],
    queryFn: () => api<SmartGrantItem[]>('/me/smart/grants'),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api<void>(`/me/smart/grants/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setConfirm(null);
      void qc.invalidateQueries({ queryKey: ['me', 'smart', 'grants'] });
    },
  });
  // 沒有授權過任何 App 時不顯示，避免讓一般病患困惑
  if (!grants.data?.length) return null;
  return (
    <Section title="已授權的 App">
      <ul className="divide-y divide-line text-sm">
        {grants.data.map((g) => (
          <li key={g.id} className="flex items-start justify-between gap-3 py-2">
            <div className="min-w-0">
              <p className="font-medium">{g.appName}</p>
              <p className="text-ink-muted">
                {g.resources.map((r) => SMART_RESOURCE_LABELS[r].replace(/（.*）/, '')).join('、')}
              </p>
              <p className="text-xs text-ink-muted">
                授權於 {formatDateTime(g.createdAt)}
                {g.lastUsedAt && `・最近讀取 ${formatDateTime(g.lastUsedAt)}`}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 text-danger"
              onClick={() => setConfirm(g)}
            >
              取消授權
            </Button>
          </li>
        ))}
      </ul>
      <Dialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={`取消「${confirm?.appName ?? ''}」的授權？`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(null)}>
              保留
            </Button>
            <Button
              variant="danger"
              disabled={revoke.isPending}
              onClick={() => confirm && revoke.mutate(confirm.id)}
            >
              取消授權
            </Button>
          </>
        }
      >
        <p>取消後這個 App 立即無法再讀取您的資料。之後想再使用，需要從 App 重新授權。</p>
        {revoke.error && <Alert className="mt-3">{revoke.error.message}</Alert>}
      </Dialog>
    </Section>
  );
}

export default function PatientMePage() {
  const slug = useClinicSlug();
  const profile = useProfile();
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const today = todayInTaipei();

  const packages = useQuery({
    queryKey: ['me', 'packages'],
    queryFn: () => api<MePackage[]>('/me/packages'),
  });
  const dispenses = useQuery({
    queryKey: ['me', 'dispenses'],
    queryFn: () => api<MeDispense[]>('/me/dispenses'),
  });
  // 登出／解除綁定後整頁重新載入，清掉畫面上的個人資料
  const leave = () => window.location.replace(`/liff/${slug}`);
  const logout = useMutation({
    mutationFn: () => api('/me/auth/logout', { method: 'POST' }),
    onSuccess: leave,
  });
  const unbind = useMutation({
    mutationFn: () => api('/me/unbind', { method: 'POST' }),
    onSuccess: leave,
  });

  const p = profile.data;
  return (
    <div className="space-y-4 px-5">
      <PatientHeader title="我的" />
      <Section>
        <p className="text-lg font-semibold">{p?.patient?.name}</p>
        <p className="text-sm text-ink-muted">
          病歷號 {p?.patient?.chartNo}・{p?.clinic.name}
        </p>
        {p?.lineDisplayName && (
          <p className="mt-1 text-sm text-ink-muted">LINE：{p.lineDisplayName}</p>
        )}
      </Section>

      <Section title="療程">
        {packages.isPending ? (
          <Skeleton className="h-16" />
        ) : !packages.data?.length ? (
          <p className="text-sm text-ink-muted">目前沒有使用中的療程。</p>
        ) : (
          <ul className="space-y-3">
            {packages.data.map((pk) => (
              <li key={pk.id}>
                <div className="mb-1 flex justify-between gap-2 text-sm">
                  <span className="font-medium">{pk.name}</span>
                  <span className="tabular-nums">
                    剩 {pk.remaining} / {pk.total} 堂
                  </span>
                </div>
                <Progress value={pk.remaining} max={pk.total} label={`${pk.name}剩餘堂數`} />
                <p className="mt-1 text-xs text-ink-muted">使用期限 {pk.expiresOn}</p>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="領藥紀錄">
        {dispenses.isPending ? (
          <Skeleton className="h-16" />
        ) : !dispenses.data?.length ? (
          <p className="text-sm text-ink-muted">尚無領藥紀錄。</p>
        ) : (
          <ul className="divide-y divide-line text-sm">
            {dispenses.data.map((d) => (
              <li key={d.id} className="py-2">
                <p className="font-medium">{d.name}</p>
                <p className="text-ink-muted">
                  {d.dispensedOn} 領 {d.days} 天份・
                  {d.nextEligibleOn <= today
                    ? '現在可以領下一次'
                    : `${formatDay(d.nextEligibleOn)} 起可領下一次`}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <AuthorizedApps />

      <div className="space-y-2 pt-2">
        <Button
          variant="secondary"
          className="w-full"
          disabled={logout.isPending}
          onClick={() => logout.mutate()}
        >
          登出
        </Button>
        <Button
          variant="ghost"
          className="w-full text-danger"
          onClick={() => setConfirmUnbind(true)}
        >
          解除 LINE 綁定
        </Button>
      </div>

      <Dialog
        open={confirmUnbind}
        onClose={() => setConfirmUnbind(false)}
        title="解除 LINE 綁定"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmUnbind(false)}>
              取消
            </Button>
            <Button variant="danger" disabled={unbind.isPending} onClick={() => unbind.mutate()}>
              解除綁定
            </Button>
          </>
        }
      >
        <p>
          解除後，這個 LINE 帳號將看不到您的資料，也不會再收到預約與療程提醒；您授權過的 App
          也會一併取消。之後可以用手機與生日重新綁定。
        </p>
        {unbind.error && <Alert className="mt-3">{unbind.error.message}</Alert>}
      </Dialog>
    </div>
  );
}
