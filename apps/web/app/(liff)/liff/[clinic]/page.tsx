'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import type { MeClinicInfo, MeProfile } from '@yangbenbu/shared';
import { Smartphone, UserPlus, UserRound } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { Logo } from '@/components/shell/logo';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { ApiError, api } from '@/lib/api';
import { useClinicSlug } from '@/lib/patient';

/** 登入後前往的頁面：只接受站內的病患端路徑 */
function safeFrom(from: string | null): string {
  // SMART 授權頁帶著加密的授權請求：重新編碼，避免 base64 的 + 被當成空白
  const authorize = /^\/authorize\?request=(.+)$/.exec(from ?? '');
  if (authorize) {
    try {
      return `/authorize?request=${encodeURIComponent(decodeURIComponent(authorize[1]!))}`;
    } catch {
      return '/home';
    }
  }
  return from && /^\/[a-z0-9/_-]*$/i.test(from) && !from.startsWith('//') ? from : '/home';
}

function Entry() {
  const slug = useClinicSlug();
  const router = useRouter();
  const from = safeFrom(useSearchParams().get('from'));
  const [lineError, setLineError] = useState<string | null>(null);
  const started = useRef(false);

  const info = useQuery({
    queryKey: ['me', 'clinic', slug],
    queryFn: () => api<MeClinicInfo>(`/me/clinic/${slug}`),
    staleTime: Infinity,
  });
  // 已經登入就直接進入
  const profile = useQuery({
    queryKey: ['me', 'profile'],
    queryFn: () => api<MeProfile>('/me'),
    retry: false,
  });
  const go = (p: MeProfile) => router.replace(`/liff/${slug}${p.bound ? from : '/bind'}`);
  useEffect(() => {
    if (profile.data) go(profile.data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.data]);

  const demo = useMutation({
    mutationFn: (persona: 'bound' | 'new') =>
      api<MeProfile>('/me/auth/demo', { method: 'POST', json: { clinicSlug: slug, persona } }),
    onSuccess: go,
  });

  // 正式環境：在 LINE 內以 LIFF 取得 ID token，交給後端驗證
  useEffect(() => {
    const liffId = info.data?.liffId;
    if (!liffId || profile.isPending || profile.data || started.current) return;
    started.current = true;
    void (async () => {
      try {
        const liff = (await import('@line/liff')).default;
        await liff.init({ liffId });
        if (!liff.isLoggedIn()) {
          liff.login({ redirectUri: window.location.href });
          return;
        }
        const idToken = liff.getIDToken();
        if (!idToken) throw new Error('LINE 沒有提供登入資訊，請確認 LIFF 已開啟 openid 權限');
        const p = await api<MeProfile>('/me/auth/line', {
          method: 'POST',
          json: { clinicSlug: slug, idToken },
        });
        go(p);
      } catch (err) {
        setLineError(err instanceof Error ? err.message : 'LINE 登入失敗');
        started.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info.data, profile.isPending, profile.data]);

  if (info.error) {
    return (
      <Alert>
        {info.error instanceof ApiError && info.error.status === 404
          ? '找不到這間診所，請確認連結是否正確。'
          : info.error.message}
      </Alert>
    );
  }
  if (info.isPending || profile.isPending || profile.data) return <Skeleton className="h-48" />;
  const { clinic, liffId, demoLogin } = info.data;

  return (
    <div className="space-y-6">
      <div>
        <p className="text-sm text-ink-muted">{clinic.name}</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">我的養本簿</h1>
        <p className="mt-2 text-ink-muted">
          查看預約與看診進度、填寫問卷、記錄健康數據與查看調理方案。
        </p>
      </div>

      {liffId ? (
        lineError ? (
          <div className="space-y-3">
            <Alert>{lineError}</Alert>
            <Button className="w-full" size="lg" onClick={() => window.location.reload()}>
              重新登入
            </Button>
          </div>
        ) : (
          <p className="text-center text-ink-muted">正在以 LINE 登入…</p>
        )
      ) : demoLogin ? (
        <div className="space-y-3">
          <div className="rounded-xl bg-ochre-100 px-4 py-3 text-sm text-ochre-700">
            <p className="font-medium">示範模式</p>
            <p className="mt-0.5">
              正式上線時病患從診所 LINE 官方帳號開啟，自動以 LINE 登入。示範站以下面兩種身分模擬：
            </p>
          </div>
          <Button
            className="h-auto w-full justify-start gap-3 px-4 py-3 text-left"
            size="lg"
            disabled={demo.isPending}
            onClick={() => demo.mutate('bound')}
          >
            <UserRound className="size-5!" />
            <span>
              <span className="block">示範病患（已綁定）</span>
              <span className="block text-xs font-normal opacity-80">
                直接看到預約、療程、問卷與調理方案
              </span>
            </span>
          </Button>
          <Button
            variant="secondary"
            className="h-auto w-full justify-start gap-3 px-4 py-3 text-left"
            size="lg"
            disabled={demo.isPending}
            onClick={() => demo.mutate('new')}
          >
            <UserPlus className="size-5!" />
            <span>
              <span className="block">第一次使用的病患</span>
              <span className="block text-xs font-normal text-ink-muted">
                體驗用手機與生日綁定病歷
              </span>
            </span>
          </Button>
          {demo.error && <Alert>{demo.error.message}</Alert>}
        </div>
      ) : (
        <div className="flex gap-3 rounded-xl border border-line bg-surface p-4 text-sm">
          <Smartphone className="mt-0.5 size-5 shrink-0 text-jade-600" />
          <p>請從 {clinic.name} 的 LINE 官方帳號選單開啟「我的養本簿」。</p>
        </div>
      )}
    </div>
  );
}

export default function PatientEntryPage() {
  return (
    <main className="px-5 py-8">
      <Logo />
      <div className="mt-10">
        <Suspense fallback={<Skeleton className="h-48" />}>
          <Entry />
        </Suspense>
      </div>
    </main>
  );
}
