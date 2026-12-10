'use client';

import { useQuery } from '@tanstack/react-query';
import { VISIT_STATUS_LABELS, localDate, maskName, type MeHome } from '@yangbenbu/shared';
import { ChevronRight, ClipboardList, Clock3 } from 'lucide-react';
import Link from 'next/link';
import { Progress, Section } from '@/components/liff/tab-bar';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { api } from '@/lib/api';
import { todayInTaipei, useLiffHref, useProfile } from '@/lib/patient';
import { formatDay, formatTime } from '@/lib/utils';

export default function PatientHomePage() {
  const href = useLiffHref();
  const profile = useProfile();
  const { data, isPending, error } = useQuery({
    queryKey: ['me', 'home'],
    queryFn: () => api<MeHome>('/me/home'),
    // 今天有看診時，候診進度每 30 秒更新
    refetchInterval: (q) => (q.state.data?.queue ? 30_000 : false),
  });

  if (error) return <Alert className="m-5">{error.message}</Alert>;
  if (isPending)
    return (
      <div className="space-y-3 p-5">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
      </div>
    );

  const name = profile.data?.patient?.name;
  const { queue, nextAppointment: next, packages, carePlan, constitution, nextDispense } = data;

  return (
    <div className="space-y-4 px-5 pt-6">
      <header>
        <p className="text-sm text-ink-muted">{profile.data?.clinic.name}</p>
        <h1 className="mt-0.5 text-xl font-semibold tracking-tight">
          {name ? `${maskName(name)} 您好` : '您好'}
        </h1>
      </header>

      {queue && (
        <Section className="border-jade-200 bg-jade-50">
          <p className="flex items-center gap-2 text-sm text-jade-700">
            <Clock3 className="size-4" /> 今日看診進度
          </p>
          <p className="mt-1 text-2xl font-semibold text-jade-800">
            {VISIT_STATUS_LABELS[queue.status]}
          </p>
          {(queue.status === 'CHECKED_IN' || queue.status === 'WAITING') && (
            <p className="mt-1 text-jade-800">
              {queue.ahead > 0 ? (
                <>
                  前面還有 <span className="text-lg font-semibold tabular-nums">{queue.ahead}</span>{' '}
                  位
                </>
              ) : (
                '下一位就是您，請留意叫號'
              )}
              {queue.doctor && <span className="text-sm">（{queue.doctor.name}醫師）</span>}
            </p>
          )}
        </Section>
      )}

      {data.pendingQuestionnaires > 0 && (
        <Link
          href={href('/questionnaires')}
          className="flex items-center gap-3 rounded-2xl bg-ochre-100 p-4 text-ochre-700"
        >
          <ClipboardList className="size-5 shrink-0" />
          <span className="flex-1">
            <span className="block font-medium">有 {data.pendingQuestionnaires} 份問卷待填寫</span>
            <span className="block text-sm">看診前填好，醫師能更了解您的狀況</span>
          </span>
          <ChevronRight className="size-5" />
        </Link>
      )}

      <Section
        title="下次預約"
        action={
          <Link href={href('/appointments')} className="text-sm text-jade-700">
            {next ? '管理' : '預約'}
          </Link>
        }
      >
        {next ? (
          <div>
            <p className="text-lg font-semibold">
              {formatDay(localDate(new Date(next.startAt)))} {formatTime(next.startAt)}
            </p>
            <p className="text-sm text-ink-muted">
              {next.doctor.name}醫師{next.service ? `・${next.service.name}` : ''}
            </p>
          </div>
        ) : (
          <p className="text-sm text-ink-muted">目前沒有預約，可以直接在這裡線上預約。</p>
        )}
      </Section>

      {packages.length > 0 && (
        <Section title="療程">
          <ul className="space-y-3">
            {packages.map((p) => (
              <li key={p.id}>
                <div className="mb-1 flex items-baseline justify-between gap-2 text-sm">
                  <span className="font-medium">{p.name}</span>
                  <span className="tabular-nums text-ink-muted">
                    剩 <span className="font-semibold text-ink">{p.remaining}</span> / {p.total} 堂
                  </span>
                </div>
                <Progress value={p.remaining} max={p.total} label={`${p.name}剩餘堂數`} />
                <p className="mt-1 text-xs text-ink-muted">使用期限 {p.expiresOn}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {carePlan && (
        <Link href={href('/plan')} className="block">
          <Section
            title={carePlan.title}
            action={
              <span className="text-sm text-ink-muted tabular-nums">
                第 {carePlan.week} / {carePlan.totalWeeks} 週
              </span>
            }
          >
            <Progress value={carePlan.week} max={carePlan.totalWeeks} label="調理方案進度" />
            {carePlan.highlights.length > 0 && (
              <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
                {carePlan.highlights.map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
            )}
          </Section>
        </Link>
      )}

      <div className="grid grid-cols-2 gap-3">
        <Section className="p-3">
          <p className="text-xs text-ink-muted">體質</p>
          <p className="mt-1 font-semibold">{constitution?.summary ?? '尚未評估'}</p>
          {constitution && (
            <p className="text-xs text-ink-muted">{constitution.submittedAt.slice(0, 10)}</p>
          )}
        </Section>
        <Section className="p-3">
          <p className="text-xs text-ink-muted">下次可領藥</p>
          {nextDispense ? (
            <>
              <p className="mt-1 font-semibold">
                {nextDispense.nextEligibleOn <= todayInTaipei()
                  ? '現在可以領'
                  : formatDay(nextDispense.nextEligibleOn)}
              </p>
              <p className="truncate text-xs text-ink-muted">{nextDispense.name}</p>
            </>
          ) : (
            <p className="mt-1 font-semibold">—</p>
          )}
        </Section>
      </div>
    </div>
  );
}
