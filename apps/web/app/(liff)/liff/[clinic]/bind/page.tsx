'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { Logo } from '@/components/shell/logo';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { FieldError, Input, Label } from '@/components/ui/input';
import { ApiError, api } from '@/lib/api';
import { useClinicSlug, useProfile } from '@/lib/patient';

interface DemoHint {
  name: string;
  phone: string;
  birthDate: string;
}

export default function BindPage() {
  const slug = useClinicSlug();
  const router = useRouter();
  const qc = useQueryClient();
  const profile = useProfile();
  const [form, setForm] = useState({ phone: '', birthDate: '', consent: false });
  const [errors, setErrors] = useState<Record<string, string>>({});
  // 修改欄位時清掉該欄位與上一次送出的錯誤
  const update = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }));
    setErrors((e) => {
      const next = { ...e };
      for (const k of Object.keys(patch)) delete next[k];
      return next;
    });
    bind.reset();
  };

  useEffect(() => {
    if (profile.data?.bound) router.replace(`/liff/${slug}/home`);
  }, [profile.data, router, slug]);

  const hints = useQuery({
    queryKey: ['me', 'demo-hints', slug],
    queryFn: () => api<DemoHint[]>(`/me/demo-hints/${slug}`),
    retry: false,
    staleTime: Infinity,
  });

  const bind = useMutation({
    mutationFn: () => api('/me/bind', { method: 'POST', json: form }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['me'] });
      router.replace(`/liff/${slug}/home`);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.problem?.errors) {
        setErrors(Object.fromEntries(err.problem.errors.map((e) => [e.path, e.message])));
      }
    },
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setErrors({});
    bind.mutate();
  };

  if (profile.isPending) return <Skeleton className="m-5 h-64" />;

  return (
    <main className="px-5 py-8">
      <Logo />
      <h1 className="mt-8 text-2xl font-semibold tracking-tight">綁定病歷資料</h1>
      <p className="mt-2 text-ink-muted">
        {profile.data?.lineDisplayName ? `${profile.data.lineDisplayName}，您好。` : ''}
        請輸入您在{profile.data?.clinic.name ?? '診所'}留存的手機號碼與生日，確認是本人後即可使用。
      </p>

      <form onSubmit={onSubmit} className="mt-6 space-y-4" noValidate>
        <div>
          <Label htmlFor="phone">手機號碼</Label>
          <Input
            id="phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            className="h-12 text-base"
            placeholder="0912345678"
            value={form.phone}
            aria-invalid={!!errors.phone}
            onChange={(e) => update({ phone: e.target.value })}
          />
          <FieldError>{errors.phone}</FieldError>
        </div>
        <div>
          <Label htmlFor="birthDate">生日</Label>
          <Input
            id="birthDate"
            type="date"
            autoComplete="bday"
            className="h-12 text-base"
            value={form.birthDate}
            aria-invalid={!!errors.birthDate}
            onChange={(e) => update({ birthDate: e.target.value })}
          />
          <FieldError>{errors.birthDate}</FieldError>
        </div>
        <label className="flex items-start gap-3 rounded-xl border border-line bg-surface p-4 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-5 accent-jade-700"
            checked={form.consent}
            onChange={(e) => update({ consent: e.target.checked })}
          />
          <span>
            我同意診所將我的 LINE 帳號與病歷資料連結，用於預約提醒、看診進度、問卷與健康管理通知。
            可以隨時在「我的」頁面解除綁定。
          </span>
        </label>
        <FieldError>{errors.consent}</FieldError>
        {bind.error && !(bind.error instanceof ApiError && bind.error.problem?.errors) && (
          <Alert>{bind.error.message}</Alert>
        )}
        <Button type="submit" size="lg" className="w-full" disabled={bind.isPending}>
          確認綁定
        </Button>
      </form>

      {hints.data && hints.data.length > 0 && (
        <section className="mt-8 rounded-xl bg-ochre-100 p-4 text-sm text-ochre-700">
          <p className="font-medium">示範資料</p>
          <p className="mt-0.5">點選一位尚未綁定的示範病患，自動帶入手機與生日：</p>
          <ul className="mt-2 space-y-1.5">
            {hints.data.map((h) => (
              <li key={h.phone}>
                <button
                  type="button"
                  className="w-full rounded-lg bg-surface/70 px-3 py-2 text-left text-ink hover:bg-surface"
                  onClick={() => update({ phone: h.phone, birthDate: h.birthDate })}
                >
                  {h.name}・{h.phone}・{h.birthDate}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
