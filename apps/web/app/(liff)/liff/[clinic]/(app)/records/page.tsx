'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  OBSERVATION_TYPES,
  PATIENT_OBSERVATION_TYPES,
  type MeQuestionnaireResult,
  type ObservationItem,
  type ObservationType,
} from '@yangbenbu/shared';
import { Plus } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { LineChart, type LineSeries } from '@/components/charts/line-chart';
import { PatientHeader, Section } from '@/components/liff/tab-bar';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { FieldError, Input, Label } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { cn } from '@/lib/utils';

const shortDate = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei',
  month: 'numeric',
  day: 'numeric',
});

type PatientType = (typeof PATIENT_OBSERVATION_TYPES)[number];

export default function PatientRecordsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const [selected, setSelected] = useState<ObservationType | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ type: 'WEIGHT' as PatientType, value: '', value2: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const obs = useQuery({
    queryKey: ['me', 'observations'],
    queryFn: () => api<ObservationItem[]>('/me/observations'),
  });
  const results = useQuery({
    queryKey: ['me', 'results'],
    queryFn: () => api<MeQuestionnaireResult[]>('/me/results'),
  });

  // 有資料的類型，加上病患可以自己記錄的類型
  const types = useMemo(() => {
    const have = new Set(obs.data?.map((o) => o.type));
    return (Object.keys(OBSERVATION_TYPES) as ObservationType[]).filter(
      (t) => have.has(t) || (PATIENT_OBSERVATION_TYPES as readonly string[]).includes(t),
    );
  }, [obs.data]);
  const type = selected ?? obs.data?.[obs.data.length - 1]?.type ?? 'WEIGHT';
  const spec = OBSERVATION_TYPES[type];
  const rows = (obs.data ?? []).filter((o) => o.type === type);

  const create = useMutation({
    mutationFn: () =>
      api('/me/observations', {
        method: 'POST',
        json: {
          type: form.type,
          value: Number(form.value),
          value2: form.type === 'BLOOD_PRESSURE' ? Number(form.value2) : null,
        },
      }),
    onSuccess: () => {
      toast('已記錄');
      setAdding(false);
      setSelected(form.type);
      setForm({ ...form, value: '', value2: '' });
      void qc.invalidateQueries({ queryKey: ['me', 'observations'] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.problem?.errors)
        setErrors(Object.fromEntries(err.problem.errors.map((e) => [e.path, e.message])));
    },
  });
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setErrors({});
    create.mutate();
  };

  const series: LineSeries[] =
    type === 'BLOOD_PRESSURE'
      ? [
          {
            label: '收縮壓',
            color: 'var(--color-series-1)',
            points: rows.map((o) => ({ x: Date.parse(o.observedAt), y: o.value })),
          },
          {
            label: '舒張壓',
            color: 'var(--color-series-2)',
            points: rows.map((o) => ({ x: Date.parse(o.observedAt), y: o.value2 ?? 0 })),
          },
        ]
      : [
          {
            label: spec.label,
            color: 'var(--color-series-1)',
            points: rows.map((o) => ({ x: Date.parse(o.observedAt), y: o.value })),
          },
        ];
  const last = rows[rows.length - 1];

  return (
    <div className="space-y-4 px-5">
      <PatientHeader title="健康紀錄">
        <Button size="sm" onClick={() => setAdding(true)}>
          <Plus /> 記錄
        </Button>
      </PatientHeader>

      {obs.error && <Alert>{obs.error.message}</Alert>}
      <div className="-mx-5 flex gap-1.5 overflow-x-auto px-5" role="group" aria-label="數據類型">
        {types.map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={t === type}
            onClick={() => setSelected(t)}
            className={cn(
              'shrink-0 rounded-full border px-3 py-1 text-sm',
              t === type
                ? 'border-jade-700 bg-jade-700 text-white'
                : 'border-line bg-surface text-ink-muted',
            )}
          >
            {OBSERVATION_TYPES[t].label}
          </button>
        ))}
      </div>

      <Section className="min-w-0 overflow-hidden">
        {obs.isPending ? (
          <Skeleton className="h-48" />
        ) : rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-ink-muted">
            還沒有{spec.label}紀錄，點右上角「記錄」開始。
          </p>
        ) : (
          <>
            <p className="text-sm text-ink-muted">
              最近一次・{shortDate.format(new Date(last!.observedAt))}
            </p>
            <p className="text-2xl font-semibold tabular-nums">
              {type === 'BLOOD_PRESSURE' ? `${last!.value}/${last!.value2}` : last!.value}
              <span className="ml-1 text-sm font-normal text-ink-muted">{spec.unit}</span>
            </p>
            {rows.length > 1 && (
              <LineChart
                className="mt-3"
                height={180}
                series={series}
                unit={spec.unit}
                formatX={(x) => shortDate.format(new Date(x))}
              />
            )}
          </>
        )}
      </Section>

      <Section title="問卷評估結果">
        {results.isPending ? (
          <Skeleton className="h-12" />
        ) : !results.data?.length ? (
          <p className="text-sm text-ink-muted">尚無評估紀錄。</p>
        ) : (
          <ul className="divide-y divide-line">
            {results.data.map((r) => (
              <li key={r.id} className="flex items-baseline justify-between gap-3 py-2">
                <span>
                  <span className="block text-sm text-ink-muted">{r.templateName}</span>
                  <span className="font-medium">{r.result.summary ?? '已完成'}</span>
                </span>
                <span className="text-xs text-ink-muted">{r.submittedAt.slice(0, 10)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title="記錄健康數據"
        footer={
          <>
            <Button variant="secondary" onClick={() => setAdding(false)}>
              取消
            </Button>
            <Button type="submit" form="obs-form" disabled={create.isPending}>
              儲存
            </Button>
          </>
        }
      >
        <form id="obs-form" onSubmit={onSubmit} className="space-y-4" noValidate>
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="類型">
            {PATIENT_OBSERVATION_TYPES.map((t) => (
              <button
                key={t}
                type="button"
                role="radio"
                aria-checked={form.type === t}
                onClick={() => setForm({ ...form, type: t })}
                className={cn(
                  'rounded-lg border py-2 text-sm',
                  form.type === t ? 'border-jade-700 bg-jade-50 font-medium' : 'border-line',
                )}
              >
                {OBSERVATION_TYPES[t].label}
              </button>
            ))}
          </div>
          <div className={cn('grid gap-3', form.type === 'BLOOD_PRESSURE' && 'grid-cols-2')}>
            <div>
              <Label htmlFor="obs-value">
                {form.type === 'BLOOD_PRESSURE' ? '收縮壓' : OBSERVATION_TYPES[form.type].label}（
                {OBSERVATION_TYPES[form.type].unit}）
              </Label>
              <Input
                id="obs-value"
                type="number"
                inputMode="decimal"
                step={OBSERVATION_TYPES[form.type].step}
                className="h-12 text-lg"
                value={form.value}
                aria-invalid={!!errors.value}
                onChange={(e) => setForm({ ...form, value: e.target.value })}
              />
              <FieldError>{errors.value}</FieldError>
            </div>
            {form.type === 'BLOOD_PRESSURE' && (
              <div>
                <Label htmlFor="obs-value2">舒張壓（mmHg）</Label>
                <Input
                  id="obs-value2"
                  type="number"
                  inputMode="numeric"
                  className="h-12 text-lg"
                  value={form.value2}
                  aria-invalid={!!errors.value2}
                  onChange={(e) => setForm({ ...form, value2: e.target.value })}
                />
                <FieldError>{errors.value2}</FieldError>
              </div>
            )}
          </div>
          {create.error && !(create.error instanceof ApiError && create.error.problem?.errors) && (
            <Alert>{create.error.message}</Alert>
          )}
        </form>
      </Dialog>
    </div>
  );
}
