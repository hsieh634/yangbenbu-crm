'use client';

import { useQuery } from '@tanstack/react-query';
import type { MeCarePlan } from '@yangbenbu/shared';
import { PatientHeader, Progress, Section } from '@/components/liff/tab-bar';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { api } from '@/lib/api';

function List({ items, empty }: { items: string[]; empty?: string }) {
  if (!items.length) return empty ? <p className="text-sm text-ink-muted">{empty}</p> : null;
  return (
    <ul className="list-disc space-y-1.5 pl-5">
      {items.map((x) => (
        <li key={x}>{x}</li>
      ))}
    </ul>
  );
}

export default function PatientPlanPage() {
  const { data, isPending, error } = useQuery({
    queryKey: ['me', 'care-plan'],
    queryFn: () => api<MeCarePlan | null>('/me/care-plan'),
  });

  return (
    <div className="space-y-4 px-5">
      <PatientHeader title="調理方案" />
      {error ? (
        <Alert>{error.message}</Alert>
      ) : isPending ? (
        <Skeleton className="h-64" />
      ) : !data ? (
        <Section>
          <p className="text-sm text-ink-muted">
            目前沒有進行中的調理方案。醫師為您開立後，飲食、作息與穴位按摩建議會顯示在這裡。
          </p>
        </Section>
      ) : (
        <>
          <Section>
            <p className="text-lg font-semibold">{data.title}</p>
            <p className="mt-0.5 text-sm text-ink-muted tabular-nums">
              {data.startDate} – {data.endDate}・第 {data.week} / {data.totalWeeks} 週
            </p>
            <div className="mt-3">
              <Progress value={data.week} max={data.totalWeeks} label="調理方案進度" />
            </div>
            {data.goals && <p className="mt-3">{data.goals}</p>}
          </Section>
          {data.treatment && (
            <Section title="治療安排">
              <p className="whitespace-pre-line">{data.treatment}</p>
            </Section>
          )}
          <Section title="飲食建議">
            <div className="space-y-3">
              <div>
                <p className="mb-1 text-sm font-medium text-jade-700">建議多吃</p>
                <List items={data.dietDo} empty="—" />
              </div>
              <div>
                <p className="mb-1 text-sm font-medium text-danger">盡量避免</p>
                <List items={data.dietAvoid} empty="—" />
              </div>
            </div>
          </Section>
          {data.lifestyle.length > 0 && (
            <Section title="生活作息">
              <List items={data.lifestyle} />
            </Section>
          )}
          {data.acupressure.length > 0 && (
            <Section title="穴位按摩">
              <List items={data.acupressure} />
            </Section>
          )}
          <p className="px-1 text-xs text-ink-muted">
            以上建議由您的醫師與健康管理師提供，身體有任何不適請先暫停並與診所聯絡。
          </p>
        </>
      )}
    </div>
  );
}
