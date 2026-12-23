'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import {
  SMART_OFFLINE_LABEL,
  SMART_RESOURCE_LABELS,
  type SmartAuthorizeInfo,
} from '@yangbenbu/shared';
import { Check, Clock, ShieldCheck } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { Section } from '@/components/liff/tab-bar';
import { Logo } from '@/components/shell/logo';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { api } from '@/lib/api';

/**
 * SMART on FHIR 授權同意畫面：第三方 App 把病患導來這裡，
 * 病患確認 App 名稱與要讀取的資料後允許或拒絕，結果導回 App。
 */
function Authorize() {
  const request = useSearchParams().get('request') ?? '';
  const info = useQuery({
    queryKey: ['me', 'smart', 'request', request],
    queryFn: () =>
      api<SmartAuthorizeInfo>(`/me/smart/request?request=${encodeURIComponent(request)}`),
    enabled: !!request,
    retry: false,
    staleTime: Infinity,
  });
  const decide = useMutation({
    mutationFn: (approve: boolean) =>
      api<{ redirect: string }>('/me/smart/decision', {
        method: 'POST',
        json: { request, approve },
      }),
    // 導回 App（App 的網址由診所管理者註冊，後端已核對）
    onSuccess: ({ redirect }) => window.location.assign(redirect),
  });

  if (!request) return <Alert>授權連結不完整，請回到 App 重新開始。</Alert>;
  if (info.error) return <Alert>{info.error.message}</Alert>;
  if (info.isPending) return <Skeleton className="h-72" />;
  const d = info.data;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">授權 App 讀取資料</h1>
        <p className="mt-2 text-ink-muted">
          <strong className="text-ink">{d.appName}</strong> 想要讀取您在{d.clinicName}
          的以下資料：
        </p>
      </div>

      <Section>
        <ul className="space-y-2.5">
          {d.resources.map((r) => (
            <li key={r} className="flex gap-2.5">
              <Check className="mt-0.5 size-4 shrink-0 text-jade-700" aria-hidden />
              <span>{SMART_RESOURCE_LABELS[r]}</span>
            </li>
          ))}
          {d.offline && (
            <li className="flex gap-2.5">
              <Clock className="mt-0.5 size-4 shrink-0 text-ochre-700" aria-hidden />
              <span>{SMART_OFFLINE_LABEL}</span>
            </li>
          )}
        </ul>
      </Section>

      <div className="flex gap-2.5 rounded-2xl bg-jade-50 p-4 text-sm text-jade-800">
        <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
        <ul className="space-y-1">
          <li>App 只能讀取您本人的資料，不能修改，也看不到身分證字號。</li>
          <li>
            授權後會回到 <span className="font-medium break-all">{d.redirectHost}</span>。
          </li>
          <li>之後隨時可以在「我的 → 已授權的 App」取消。</li>
        </ul>
      </div>

      {decide.error && <Alert>{decide.error.message}</Alert>}
      <div className="grid grid-cols-2 gap-2 pt-1">
        <Button
          variant="secondary"
          size="lg"
          disabled={decide.isPending}
          onClick={() => decide.mutate(false)}
        >
          不允許
        </Button>
        <Button size="lg" disabled={decide.isPending} onClick={() => decide.mutate(true)}>
          允許
        </Button>
      </div>
    </div>
  );
}

export default function AuthorizePage() {
  return (
    <main className="space-y-6 px-5 py-8">
      <Logo />
      <Suspense fallback={<Skeleton className="h-72" />}>
        <Authorize />
      </Suspense>
    </main>
  );
}
