'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  OBSERVATION_TYPE_KEYS,
  OBSERVATION_TYPES,
  type ObservationItem,
  type ObservationType,
} from '@yangbenbu/shared';
import { Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { LineChart, type LineSeries } from '@/components/charts/line-chart';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, EmptyState, Skeleton } from '@/components/ui/feedback';
import { Select } from '@/components/ui/form';
import { FieldError, Input, Label } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { cn, formatDateTime } from '@/lib/utils';

const shortDate = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei',
  month: 'numeric',
  day: 'numeric',
});

function format(o: ObservationItem) {
  const spec = OBSERVATION_TYPES[o.type];
  return o.type === 'BLOOD_PRESSURE'
    ? `${o.value}/${o.value2} ${spec.unit}`
    : `${o.value} ${spec.unit}`;
}

export function ObservationsPanel({ patientId }: { patientId: string }) {
  const can = useCan();
  const toast = useToast();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<ObservationType | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({
    type: 'WEIGHT' as ObservationType,
    value: '',
    value2: '',
    note: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const { data, isPending, error } = useQuery({
    queryKey: ['observations', patientId],
    queryFn: () => api<ObservationItem[]>(`/patients/${patientId}/observations?days=365`),
  });
  const types = useMemo(
    () => OBSERVATION_TYPE_KEYS.filter((t) => data?.some((o) => o.type === t)),
    [data],
  );
  const type = selected && types.includes(selected) ? selected : types[0];

  const create = useMutation({
    mutationFn: () =>
      api(`/patients/${patientId}/observations`, {
        method: 'POST',
        json: {
          type: form.type,
          value: Number(form.value),
          value2: form.type === 'BLOOD_PRESSURE' ? Number(form.value2) : null,
          note: form.note || null,
        },
      }),
    onSuccess: () => {
      toast('已記錄');
      setAdding(false);
      setSelected(form.type);
      setForm({ ...form, value: '', value2: '', note: '' });
      void qc.invalidateQueries({ queryKey: ['observations', patientId] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.problem?.errors) {
        setErrors(Object.fromEntries(err.problem.errors.map((e) => [e.path, e.message])));
      }
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/observations/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['observations', patientId] }),
  });

  if (error) return <Alert>{error.message}</Alert>;
  if (isPending) return <Skeleton className="h-64 w-full" />;

  const rows = (data ?? []).filter((o) => o.type === type);
  const spec = type ? OBSERVATION_TYPES[type] : null;
  const series: LineSeries[] = !type
    ? []
    : type === 'BLOOD_PRESSURE'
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
            label: spec!.label,
            color: 'var(--color-series-1)',
            points: rows.map((o) => ({ x: Date.parse(o.observedAt), y: o.value })),
          },
        ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="數據類型">
          {types.map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={t === type}
              onClick={() => setSelected(t)}
              className={cn(
                'rounded-full border px-3 py-1 text-sm',
                t === type
                  ? 'border-jade-700 bg-jade-700 text-white'
                  : 'border-line text-ink-muted hover:border-jade-500',
              )}
            >
              {OBSERVATION_TYPES[t].label}
            </button>
          ))}
        </div>
        {can('health:write') && (
          <Button variant="secondary" onClick={() => setAdding(true)}>
            <Plus /> 記錄數據
          </Button>
        )}
      </div>

      {!type ? (
        <Card>
          <EmptyState title="尚無健康數據">Phase 3 起病患也可以在 LINE 自行記錄。</EmptyState>
        </Card>
      ) : (
        <div className="grid gap-4 xl:grid-cols-[2fr_1fr]">
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle>
                {spec!.label}
                <span className="ml-2 text-xs font-normal text-ink-muted">
                  {spec!.unit}・近一年
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <LineChart
                series={series}
                unit={spec!.unit}
                formatX={(x) => shortDate.format(new Date(x))}
              />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>最近紀錄</CardTitle>
            </CardHeader>
            <ul className="max-h-80 divide-y divide-line overflow-y-auto text-sm">
              {[...rows]
                .reverse()
                .slice(0, 30)
                .map((o) => (
                  <li key={o.id} className="flex items-center justify-between gap-2 px-5 py-2">
                    <span>
                      <span className="font-medium tabular-nums">{format(o)}</span>
                      <span className="ml-2 text-xs text-ink-muted">
                        {formatDateTime(o.observedAt)}
                      </span>
                      {o.source === 'PATIENT' && (
                        <Badge className="ml-2" title="病患自行記錄">
                          自填
                        </Badge>
                      )}
                      {o.source === 'HIS' && (
                        <Badge className="ml-2" title="由 HIS 回寫">
                          HIS
                        </Badge>
                      )}
                    </span>
                    {can('health:write') && (
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="刪除這筆紀錄"
                        onClick={() => remove.mutate(o.id)}
                      >
                        <Trash2 />
                      </Button>
                    )}
                  </li>
                ))}
            </ul>
          </Card>
        </div>
      )}

      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title="記錄健康數據"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAdding(false)}>
              取消
            </Button>
            <Button disabled={!form.value || create.isPending} onClick={() => create.mutate()}>
              記錄
            </Button>
          </>
        }
      >
        {create.error && !(create.error instanceof ApiError && create.error.problem?.errors) && (
          <Alert className="mb-3">{create.error.message}</Alert>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Label htmlFor="obs-type">項目</Label>
            <Select
              id="obs-type"
              value={form.type}
              onChange={(e) => {
                setForm({ ...form, type: e.target.value as ObservationType });
                setErrors({});
              }}
            >
              {OBSERVATION_TYPE_KEYS.map((t) => (
                <option key={t} value={t}>
                  {OBSERVATION_TYPES[t].label}（{OBSERVATION_TYPES[t].unit}）
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="obs-value">{form.type === 'BLOOD_PRESSURE' ? '收縮壓' : '數值'}</Label>
            <Input
              id="obs-value"
              type="number"
              inputMode="decimal"
              step={OBSERVATION_TYPES[form.type].step}
              value={form.value}
              onChange={(e) => setForm({ ...form, value: e.target.value })}
            />
            <FieldError>{errors.value}</FieldError>
          </div>
          {form.type === 'BLOOD_PRESSURE' && (
            <div>
              <Label htmlFor="obs-value2">舒張壓</Label>
              <Input
                id="obs-value2"
                type="number"
                value={form.value2}
                onChange={(e) => setForm({ ...form, value2: e.target.value })}
              />
              <FieldError>{errors.value2}</FieldError>
            </div>
          )}
          <div className="sm:col-span-2">
            <Label htmlFor="obs-note">備註</Label>
            <Input
              id="obs-note"
              maxLength={200}
              value={form.note}
              onChange={(e) => setForm({ ...form, note: e.target.value })}
            />
          </div>
        </div>
      </Dialog>
    </div>
  );
}
