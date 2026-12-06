'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { addDays, REPORT_LABELS, type ReportResult, type ReportType } from '@yangbenbu/shared';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { LineChart } from '@/components/charts/line-chart';
import { RequirePermission } from '@/components/shell/guards';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, EmptyState, PageHeader, Skeleton } from '@/components/ui/feedback';
import { Table, Td, Th } from '@/components/ui/table';
import { Tabs } from '@/components/ui/tabs';
import { api } from '@/lib/api';
import { useClinicConfig } from '@/lib/queries';
import { cn } from '@/lib/utils';

const PRESETS = [
  { days: 7, label: '近 7 天' },
  { days: 30, label: '近 30 天' },
  { days: 90, label: '近 90 天' },
];
const shortDate = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'UTC',
  month: 'numeric',
  day: 'numeric',
});

function Report({ type, from, to }: { type: ReportType; from: string; to: string }) {
  const qs = `from=${from}&to=${to}`;
  const { data, isPending, error, isPlaceholderData } = useQuery({
    queryKey: ['reports', type, from, to],
    queryFn: () => api<ReportResult>(`/reports/${type}?${qs}`),
    placeholderData: keepPreviousData,
  });
  if (error) return <Alert>{error.message}</Alert>;
  if (isPending) return <Skeleton className="h-80 w-full" />;
  return (
    <div className={cn('space-y-4', isPlaceholderData && 'opacity-60 transition-opacity')}>
      {data.scope === 'self' && <p className="text-sm text-ink-muted">醫師只看得到本人的數據。</p>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {data.summary.map((s) => (
          <Card key={s.label} className="px-4 py-3">
            <p className="text-xs text-ink-muted">{s.label}</p>
            <p className="mt-1 text-xl font-semibold">{s.value}</p>
            {s.hint && <p className="text-xs text-ink-muted">{s.hint}</p>}
          </Card>
        ))}
      </div>
      {data.series && (
        <Card>
          <CardHeader>
            <CardTitle>每日趨勢</CardTitle>
          </CardHeader>
          <CardContent>
            <LineChart
              series={data.series.map((s, i) => ({
                label: s.label,
                color: i === 0 ? 'var(--color-series-1)' : 'var(--color-series-2)',
                points: s.points.map((p) => ({ x: Date.parse(`${p.date}T00:00:00Z`), y: p.value })),
              }))}
              unit="人次"
              formatX={(x) => shortDate.format(new Date(x))}
            />
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader className="flex items-center justify-between">
          <CardTitle>明細</CardTitle>
          <a
            href={`/api/v1/reports/${type}?${qs}&format=csv`}
            className="inline-flex items-center gap-1.5 text-sm text-jade-700 hover:underline"
          >
            <Download className="size-4" /> 匯出 CSV
          </a>
        </CardHeader>
        {data.table.rows.length === 0 ? (
          <EmptyState title="這段期間沒有資料" />
        ) : (
          <Table>
            <thead>
              <tr>
                {data.table.columns.map((c) => (
                  <Th key={c.key} className={cn(c.numeric && 'text-right')}>
                    {c.label}
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.table.rows.map((r, i) => (
                <tr key={i}>
                  {data.table.columns.map((c) => (
                    <Td key={c.key} className={cn(c.numeric && 'text-right tabular-nums')}>
                      {r[c.key]}
                    </Td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function Reports() {
  const { data: config } = useClinicConfig();
  const today = config?.clinic.today;
  const { data: available } = useQuery({
    queryKey: ['reports', 'available'],
    queryFn: () => api<{ types: ReportType[] }>('/reports'),
  });
  const [type, setType] = useState<ReportType | null>(null);
  const [days, setDays] = useState(30);
  const types = available?.types ?? [];
  const current = type && types.includes(type) ? type : types[0];

  return (
    <>
      <PageHeader
        title="報表"
        description="所有報表都可匯出 CSV；匯出會記錄在稽核紀錄"
        actions={
          <div
            className="flex rounded-lg border border-line p-0.5 text-sm"
            role="group"
            aria-label="期間"
          >
            {PRESETS.map((p) => (
              <button
                key={p.days}
                type="button"
                aria-pressed={days === p.days}
                onClick={() => setDays(p.days)}
                className={cn(
                  'rounded-md px-3 py-1',
                  days === p.days ? 'bg-jade-700 text-white' : 'text-ink-muted',
                )}
              >
                {p.label}
              </button>
            ))}
          </div>
        }
      />
      {types.length > 1 && (
        <Tabs
          className="mb-6"
          value={current!}
          onChange={setType}
          tabs={types.map((t) => ({ value: t, label: REPORT_LABELS[t] }))}
        />
      )}
      {current && today ? (
        <Report type={current} from={addDays(today, -(days - 1))} to={today} />
      ) : (
        <Skeleton className="h-80 w-full" />
      )}
    </>
  );
}

export default function ReportsPage() {
  return (
    <RequirePermission permission="report:read">
      <Reports />
    </RequirePermission>
  );
}
