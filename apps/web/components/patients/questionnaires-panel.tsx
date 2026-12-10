'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import {
  CCMQ_VERDICT_LABELS,
  RESPONSE_SOURCE_LABELS,
  type AnswerValue,
  type Question,
  type QuestionnaireResponseDetail,
  type QuestionnaireResponseItem,
  type QuestionnaireTemplateItem,
} from '@yangbenbu/shared';
import { ClipboardPen, Lock, Send } from 'lucide-react';
import { useState } from 'react';
import { MeterList } from '@/components/charts/meter-list';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, EmptyState, Skeleton } from '@/components/ui/feedback';
import { Select } from '@/components/ui/form';
import { useToast } from '@/components/ui/toast';
import { api } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { formatDateTime } from '@/lib/utils';

/**
 * 發放問卷：
 * - 現場平板填寫：在新分頁開啟全螢幕填寫畫面，交給病患
 * - LINE 發送：已綁定 LINE 的病患會收到填寫連結，可以在家填
 */
export function KioskLauncher({ patientId }: { patientId: string }) {
  const toast = useToast();
  const { data: templates } = useQuery({
    queryKey: ['questionnaire-templates'],
    queryFn: () => api<QuestionnaireTemplateItem[]>('/questionnaire-templates'),
  });
  const [templateId, setTemplateId] = useState('');
  const chosen = templateId || templates?.[0]?.id || '';
  const invite = useMutation({
    mutationFn: () =>
      api<{ delivery: 'queued' | 'not_bound' | 'duplicate' }>(
        `/patients/${patientId}/questionnaire-invites`,
        { method: 'POST', json: { templateId: chosen } },
      ),
    onSuccess: (r) =>
      toast(
        r.delivery === 'not_bound'
          ? '病患尚未綁定 LINE：問卷已建立，綁定後可在「我的養本簿」填寫'
          : '已透過 LINE 傳送問卷連結',
      ),
    onError: (err) => toast(err.message, 'error'),
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        aria-label="選擇問卷"
        className="w-56"
        value={chosen}
        onChange={(e) => setTemplateId(e.target.value)}
      >
        {templates?.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </Select>
      <Button
        variant="secondary"
        disabled={!chosen}
        onClick={() =>
          window.open(`/kiosk/questionnaire?patient=${patientId}&template=${chosen}`, '_blank')
        }
      >
        <ClipboardPen /> 現場平板填寫
      </Button>
      <Button
        variant="secondary"
        disabled={!chosen || invite.isPending}
        onClick={() => invite.mutate()}
      >
        <Send /> LINE 發送
      </Button>
    </div>
  );
}

function formatAnswer(q: Question, v: AnswerValue | undefined): string {
  if (v === undefined) return '（未填）';
  switch (q.type) {
    case 'single':
      return q.options.find((o) => o.value === v)?.label ?? String(v);
    case 'multi':
      return (
        (v as string[]).map((x) => q.options.find((o) => o.value === x)?.label ?? x).join('、') ||
        '（無）'
      );
    case 'scale':
      return q.labels?.[(v as number) - q.min]
        ? `${q.labels[(v as number) - q.min]}（${v}）`
        : String(v);
    case 'number':
      return `${v}${q.unit ? ` ${q.unit}` : ''}`;
    case 'text':
      return String(v);
  }
}

function ResultCard({
  latest,
  previous,
}: {
  latest: QuestionnaireResponseItem;
  previous?: QuestionnaireResponseItem;
}) {
  const ccmq = latest.result.method === 'ccmq';
  const prev = new Map(previous?.result.dimensions.map((d) => [d.key, d.score]));
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <CardTitle>{latest.template.name}</CardTitle>
          <p className="mt-1 text-xs text-ink-muted">
            {formatDateTime(latest.submittedAt)}
            {previous &&
              `・與 ${formatDateTime(previous.submittedAt).slice(0, 10)} 比較（黑色刻度為前次）`}
          </p>
        </div>
        {latest.result.summary && (
          <Badge tone="jade" className="px-3 py-1 text-sm">
            {latest.result.summary}
          </Badge>
        )}
      </CardHeader>
      <CardContent>
        <MeterList
          thresholds={
            ccmq
              ? [
                  { value: 30, label: '30' },
                  { value: 40, label: '40' },
                ]
              : [
                  { value: 60, label: '60' },
                  { value: 80, label: '80' },
                ]
          }
          rows={latest.result.dimensions.map((d) => ({
            key: d.key,
            label: d.label,
            value: d.score,
            previous: prev.get(d.key) ?? null,
            note: d.verdict ? CCMQ_VERDICT_LABELS[d.verdict] : d.band,
            emphasis: ccmq
              ? d.verdict === 'YES' || d.verdict === 'BASICALLY_YES'
              : d.band !== '良好',
          }))}
        />
        {ccmq && (
          <p className="mt-3 text-xs text-ink-muted">
            刻度線 30、40：轉化分 ≥40 判定為「是」、30–39 為「傾向是」；平和質 ≥60 且其他體質皆
            &lt;30 為「是」。示範用簡版問卷，臨床請採用標準全版。
          </p>
        )}
      </CardContent>
    </Card>
  );
}

export function QuestionnairesPanel({ patientId }: { patientId: string }) {
  const can = useCan();
  const [openId, setOpenId] = useState<string | null>(null);
  const canRead = can('health:read');
  const { data, isPending, error } = useQuery({
    queryKey: ['questionnaire-responses', patientId],
    queryFn: () =>
      api<QuestionnaireResponseItem[]>(`/patients/${patientId}/questionnaire-responses`),
    enabled: canRead,
  });
  const detail = useQuery({
    queryKey: ['questionnaire-response', openId],
    queryFn: () => api<QuestionnaireResponseDetail>(`/questionnaire-responses/${openId}`),
    enabled: !!openId,
  });

  const latestByTemplate = new Map<string, QuestionnaireResponseItem[]>();
  for (const r of data ?? [])
    latestByTemplate.set(r.template.id, [...(latestByTemplate.get(r.template.id) ?? []), r]);

  return (
    <div className="space-y-4">
      {can('questionnaire:assign') && (
        <Card className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <p className="text-sm text-ink-muted">
            平板：交給病患現場填寫，完成後畫面不顯示結果。LINE：病患在手機上填寫，可以分次完成。
          </p>
          <KioskLauncher patientId={patientId} />
        </Card>
      )}
      {!canRead ? (
        <Card className="px-5 py-6">
          <p className="flex items-center gap-2 text-sm text-ink-muted">
            <Lock className="size-4" /> 您的角色可以發放問卷，但無法檢視作答結果
          </p>
        </Card>
      ) : error ? (
        <Alert>{error.message}</Alert>
      ) : isPending ? (
        <Skeleton className="h-64 w-full" />
      ) : data.length === 0 ? (
        <Card>
          <EmptyState title="尚未填寫問卷" />
        </Card>
      ) : (
        <>
          <div className="grid gap-4 xl:grid-cols-2">
            {[...latestByTemplate.values()].map(([latest, previous]) => (
              <ResultCard key={latest!.id} latest={latest!} previous={previous} />
            ))}
          </div>
          <Card>
            <CardHeader>
              <CardTitle>填寫紀錄</CardTitle>
            </CardHeader>
            <ul className="divide-y divide-line text-sm">
              {data.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => setOpenId(r.id)}
                    className="flex w-full flex-wrap items-center justify-between gap-2 px-5 py-3 text-left hover:bg-jade-50/50"
                  >
                    <span>
                      <span className="font-medium">{r.template.name}</span>
                      <span className="ml-2 text-xs text-ink-muted">
                        {formatDateTime(r.submittedAt)}・{RESPONSE_SOURCE_LABELS[r.source]}
                        {r.filledBy && `・${r.filledBy.name} 發放`}
                      </span>
                    </span>
                    <span className="text-ink-muted">{r.result.summary}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}

      <Dialog
        open={!!openId}
        onClose={() => setOpenId(null)}
        className="max-w-2xl"
        title={detail.data?.template.name ?? '問卷'}
        description={
          detail.data &&
          `${formatDateTime(detail.data.submittedAt)}・第 ${detail.data.templateVersion} 版・${detail.data.result.summary ?? ''}`
        }
      >
        {detail.isPending ? (
          <Skeleton className="h-64 w-full" />
        ) : detail.data ? (
          <ol className="space-y-3 text-sm">
            {detail.data.definition.questions.map((q, i) => (
              <li key={q.id} className="grid gap-1 sm:grid-cols-[1fr_12rem] sm:gap-4">
                <span className="text-ink-muted">
                  {i + 1}. {q.text}
                </span>
                <span className="font-medium">{formatAnswer(q, detail.data.answers[q.id])}</span>
              </li>
            ))}
          </ol>
        ) : null}
      </Dialog>
    </div>
  );
}
