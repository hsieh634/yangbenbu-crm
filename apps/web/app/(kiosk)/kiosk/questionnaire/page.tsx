'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import type { AnswerValue, KioskContext, Question, ResponseReceipt } from '@yangbenbu/shared';
import { CheckCircle2 } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useState } from 'react';
import { Logo } from '@/components/shell/logo';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { Textarea } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { ApiError, api } from '@/lib/api';
import { cn } from '@/lib/utils';

const choice =
  'min-h-12 rounded-xl border-2 px-4 py-2.5 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-jade-100';
const chosen = 'border-jade-600 bg-jade-50 font-medium text-jade-800';
const idle = 'border-line bg-surface hover:border-jade-200';

function QuestionInput({
  q,
  value,
  onChange,
}: {
  q: Question;
  value: AnswerValue | undefined;
  onChange: (v: AnswerValue | undefined) => void;
}) {
  switch (q.type) {
    case 'scale': {
      const steps = Array.from({ length: q.max - q.min + 1 }, (_, i) => q.min + i);
      return (
        <div className="grid grid-cols-5 gap-2" role="radiogroup" aria-label={q.text}>
          {steps.map((v, i) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={value === v}
              onClick={() => onChange(v)}
              className={cn(
                choice,
                'px-1 text-center text-sm sm:text-base',
                value === v ? chosen : idle,
              )}
            >
              {q.labels?.[i] ?? v}
            </button>
          ))}
        </div>
      );
    }
    case 'single':
      return (
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={q.text}>
          {q.options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={value === o.value}
              onClick={() => onChange(o.value)}
              className={cn(choice, value === o.value ? chosen : idle)}
            >
              {o.label}
            </button>
          ))}
        </div>
      );
    case 'multi': {
      const list = Array.isArray(value) ? value : [];
      return (
        <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label={q.text}>
          {q.options.map((o) => {
            const on = list.includes(o.value);
            return (
              <button
                key={o.value}
                type="button"
                role="checkbox"
                aria-checked={on}
                onClick={() =>
                  onChange(on ? list.filter((x) => x !== o.value) : [...list, o.value])
                }
                className={cn(choice, on ? chosen : idle)}
              >
                {on ? '✓ ' : ''}
                {o.label}
              </button>
            );
          })}
        </div>
      );
    }
    case 'number':
      return (
        <div className="flex items-center gap-3">
          <Input
            type="number"
            inputMode="decimal"
            step="0.5"
            min={q.min}
            max={q.max}
            aria-label={q.text}
            className="h-12 w-40 text-lg"
            value={typeof value === 'number' ? value : ''}
            onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
          />
          {q.unit && <span className="text-lg text-ink-muted">{q.unit}</span>}
        </div>
      );
    case 'text':
      return (
        <Textarea
          aria-label={q.text}
          rows={3}
          maxLength={q.maxLength}
          className="text-base"
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value)}
        />
      );
  }
}

function Kiosk() {
  const params = useSearchParams();
  const patientId = params.get('patient') ?? '';
  const templateId = params.get('template') ?? '';
  const [answers, setAnswers] = useState<Record<string, AnswerValue>>({});
  const [missing, setMissing] = useState<Set<string>>(new Set());
  const { data, isPending, error } = useQuery({
    queryKey: ['kiosk', patientId, templateId],
    queryFn: () =>
      api<KioskContext>(`/patients/${patientId}/questionnaire-kiosk?templateId=${templateId}`),
    enabled: !!patientId && !!templateId,
    staleTime: Infinity,
  });
  const submit = useMutation({
    mutationFn: () =>
      api<ResponseReceipt>(`/patients/${patientId}/questionnaire-responses`, {
        method: 'POST',
        json: { templateId, answers, source: 'CLINIC_TABLET' },
      }),
    onError: (err) => {
      if (err instanceof ApiError && err.problem?.errors) {
        setMissing(new Set(err.problem.errors.map((e) => e.path)));
      }
    },
  });

  const questions = useMemo(() => data?.template.definition.questions ?? [], [data]);
  const answered = questions.filter((q) => {
    const v = answers[q.id];
    return v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0);
  }).length;

  if (!patientId || !templateId) return <Alert>連結不完整，請從病患頁面重新開啟。</Alert>;
  if (error) return <Alert>{error.message}</Alert>;
  if (isPending) return <Skeleton className="h-96 w-full" />;

  if (submit.isSuccess) {
    return (
      <div className="mx-auto mt-24 max-w-md text-center">
        <CheckCircle2 className="mx-auto size-16 text-jade-600" />
        <h1 className="mt-6 text-2xl font-semibold">填寫完成，謝謝您！</h1>
        <p className="mt-2 text-ink-muted">請將平板交還給櫃檯人員。</p>
        <Button variant="secondary" className="mt-10" onClick={() => window.close()}>
          結束（工作人員操作）
        </Button>
      </div>
    );
  }

  const onSubmit = () => {
    const empty = questions.filter((q) => {
      const v = answers[q.id];
      return q.required && (v === undefined || v === '' || (Array.isArray(v) && v.length === 0));
    });
    if (empty.length) {
      setMissing(new Set(empty.map((q) => q.id)));
      document
        .getElementById(`q-${empty[0]!.id}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    submit.mutate();
  };

  return (
    <div className="mx-auto max-w-3xl pb-32">
      <header className="mb-6">
        <p className="text-lg">
          <span className="font-semibold">{data.patient.displayName}</span> 您好
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">{data.template.name}</h1>
        {data.template.definition.intro && (
          <p className="mt-2 text-ink-muted">{data.template.definition.intro}</p>
        )}
      </header>

      <ol className="space-y-4">
        {questions.map((q, i) => (
          <li
            key={q.id}
            id={`q-${q.id}`}
            className={cn(
              'rounded-2xl border bg-surface p-5',
              missing.has(q.id) ? 'border-danger' : 'border-line',
            )}
          >
            <p className="mb-3 text-lg">
              <span className="mr-2 text-ink-muted tabular-nums">{i + 1}.</span>
              {q.text}
              {!q.required && <span className="ml-2 text-sm text-ink-muted">（選填）</span>}
            </p>
            <QuestionInput
              q={q}
              value={answers[q.id]}
              onChange={(v) => {
                setAnswers((a) => {
                  const next = { ...a };
                  if (v === undefined) delete next[q.id];
                  else next[q.id] = v;
                  return next;
                });
                setMissing((m) => {
                  const n = new Set(m);
                  n.delete(q.id);
                  return n;
                });
              }}
            />
            {missing.has(q.id) && <p className="mt-2 text-sm text-danger">請回答這一題</p>}
          </li>
        ))}
      </ol>

      <div className="fixed inset-x-0 bottom-0 border-t border-line bg-surface/95 px-4 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-center gap-4">
          <div className="flex-1">
            <p className="mb-1 text-sm text-ink-muted tabular-nums">
              已完成 {answered} / {questions.length} 題
            </p>
            <div className="h-2 rounded-full bg-jade-50">
              <div
                className="h-full rounded-full bg-jade-600 transition-all"
                style={{ width: `${(answered / Math.max(1, questions.length)) * 100}%` }}
              />
            </div>
          </div>
          <Button size="lg" onClick={onSubmit} disabled={submit.isPending}>
            送出
          </Button>
        </div>
        {submit.error && !(submit.error instanceof ApiError && submit.error.problem?.errors) && (
          <Alert className="mx-auto mt-2 max-w-3xl">{submit.error.message}</Alert>
        )}
      </div>
    </div>
  );
}

export default function KioskQuestionnairePage() {
  return (
    <div className="min-h-dvh bg-paper px-4 py-6 sm:px-8">
      <div className="mx-auto mb-6 max-w-3xl">
        <Logo />
      </div>
      <Suspense fallback={<Skeleton className="mx-auto h-96 max-w-3xl" />}>
        <Kiosk />
      </Suspense>
    </div>
  );
}
