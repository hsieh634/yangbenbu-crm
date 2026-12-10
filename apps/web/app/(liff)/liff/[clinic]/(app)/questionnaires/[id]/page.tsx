'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AnswerValue, Answers, MeInviteDetail, ResponseReceipt } from '@yangbenbu/shared';
import { CheckCircle2 } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { QuestionInput } from '@/components/questionnaire/question-input';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { ApiError, api } from '@/lib/api';
import { useLiffHref } from '@/lib/patient';
import { cn } from '@/lib/utils';

const isEmpty = (v: unknown) => v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

export default function PatientQuestionnairePage() {
  const { id } = useParams<{ id: string }>();
  const href = useLiffHref();
  const qc = useQueryClient();
  const [answers, setAnswers] = useState<Answers | null>(null);
  const [missing, setMissing] = useState<Set<string>>(new Set());
  const dirty = useRef(false);

  const { data, isPending, error } = useQuery({
    queryKey: ['me', 'questionnaire', id],
    queryFn: () => api<MeInviteDetail>(`/me/questionnaires/${id}`),
    staleTime: Infinity,
  });
  const current = answers ?? data?.draft ?? {};

  // 填到一半離開也不會遺失：停止作答 1.5 秒後自動暫存
  const saveDraft = useMutation({
    mutationFn: (a: Answers) =>
      api(`/me/questionnaires/${id}/draft`, { method: 'PUT', json: { answers: a } }),
  });
  useEffect(() => {
    if (!answers || !dirty.current) return;
    const t = setTimeout(() => {
      dirty.current = false;
      saveDraft.mutate(answers);
    }, 1500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answers]);

  const submit = useMutation({
    mutationFn: () =>
      api<ResponseReceipt & { summary: string | null }>(`/me/questionnaires/${id}/submit`, {
        method: 'POST',
        json: { answers: current },
      }),
    onSuccess: () =>
      void qc.invalidateQueries({
        queryKey: ['me'],
        predicate: (q) => q.queryKey[1] !== 'questionnaire',
      }),
    onError: (err) => {
      if (err instanceof ApiError && err.problem?.errors)
        setMissing(new Set(err.problem.errors.map((e) => e.path)));
    },
  });

  const questions = useMemo(() => data?.definition.questions ?? [], [data]);
  const answered = questions.filter((q) => !isEmpty(current[q.id])).length;

  if (submit.isSuccess) {
    return (
      <div className="px-5 pt-16 text-center">
        <CheckCircle2 className="mx-auto size-14 text-jade-600" />
        <h1 className="mt-5 text-xl font-semibold">填寫完成，謝謝您！</h1>
        {submit.data.summary && (
          <p className="mt-3 text-ink-muted">
            評估結果：<span className="font-semibold text-ink">{submit.data.summary}</span>
            <br />
            看診時醫師會再為您說明。
          </p>
        )}
        <Link
          href={href('/home')}
          className="mt-8 inline-flex h-11 items-center rounded-lg bg-jade-700 px-6 text-white"
        >
          回首頁
        </Link>
      </div>
    );
  }

  if (error) return <Alert className="m-5">{error.message}</Alert>;
  if (isPending) return <Skeleton className="m-5 h-96" />;

  const onChange = (qid: string, v: AnswerValue | undefined) => {
    dirty.current = true;
    const next = { ...current };
    if (v === undefined) delete next[qid];
    else next[qid] = v;
    setAnswers(next);
    setMissing((m) => {
      const n = new Set(m);
      n.delete(qid);
      return n;
    });
  };
  const onSubmit = () => {
    const empty = questions.filter((q) => q.required && isEmpty(current[q.id]));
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
    <div className="px-4 pt-6 pb-28">
      <header className="mb-4 px-1">
        <h1 className="text-xl font-semibold tracking-tight">{data.template.name}</h1>
        {data.definition.intro && (
          <p className="mt-1 text-sm text-ink-muted">{data.definition.intro}</p>
        )}
      </header>
      <ol className="space-y-3">
        {questions.map((q, i) => (
          <li
            key={q.id}
            id={`q-${q.id}`}
            className={cn(
              'rounded-2xl border bg-surface p-4',
              missing.has(q.id) ? 'border-danger' : 'border-line',
            )}
          >
            <p className="mb-3">
              <span className="mr-1.5 text-ink-muted tabular-nums">{i + 1}.</span>
              {q.text}
              {!q.required && <span className="ml-1 text-sm text-ink-muted">（選填）</span>}
            </p>
            <QuestionInput q={q} value={current[q.id]} onChange={(v) => onChange(q.id, v)} />
            {missing.has(q.id) && <p className="mt-2 text-sm text-danger">請回答這一題</p>}
          </li>
        ))}
      </ol>

      {/* 問卷頁不顯示下方分頁列，送出按鈕固定在底部 */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto flex max-w-md items-center gap-3">
          <div className="flex-1">
            <p className="mb-1 text-xs text-ink-muted tabular-nums">
              {answered} / {questions.length} 題
              {saveDraft.isPending ? '・暫存中' : saveDraft.isSuccess ? '・已自動暫存' : ''}
            </p>
            <div className="h-1.5 rounded-full bg-jade-50">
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
          <Alert className="mx-auto mt-2 max-w-md">{submit.error.message}</Alert>
        )}
      </div>
    </div>
  );
}
