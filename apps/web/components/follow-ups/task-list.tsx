'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CONTACT_OUTCOME_LABELS,
  CONTACT_OUTCOMES,
  FOLLOW_UP_CHANNEL_LABELS,
  FOLLOW_UP_CHANNELS,
  FOLLOW_UP_SOURCE_LABELS,
  FOLLOW_UP_STATUS_LABELS,
  type ContactOutcome,
  type FollowUpChannel,
  type FollowUpListQuery,
  type FollowUpTaskItem,
} from '@yangbenbu/shared';
import { Phone, SkipForward } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, EmptyState, Skeleton } from '@/components/ui/feedback';
import { Select, Textarea } from '@/components/ui/form';
import { Input, Label } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError, api, queryString } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { useClinicConfig } from '@/lib/queries';
import { cn, formatDateTime, formatDay } from '@/lib/utils';

const errorMessage = (err: unknown) =>
  err instanceof ApiError ? (err.problem?.errors?.[0]?.message ?? err.message) : '操作失敗';

function ContactDialog({ task, onClose }: { task: FollowUpTaskItem; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { data: config } = useClinicConfig();
  const [channel, setChannel] = useState<FollowUpChannel>(task.channel);
  const [outcome, setOutcome] = useState<ContactOutcome>('REACHED');
  const [note, setNote] = useState('');
  const [nextDate, setNextDate] = useState('');
  const [nextTitle, setNextTitle] = useState('');
  const save = useMutation({
    mutationFn: () =>
      api<{ taskStatus: string; nextTaskId: string | null }>(`/follow-ups/${task.id}/contacts`, {
        method: 'POST',
        json: {
          channel,
          outcome,
          note: note || null,
          nextFollowUpDate: nextDate || null,
          nextFollowUpTitle: nextTitle || null,
        },
      }),
    onSuccess: (r) => {
      toast(
        r.taskStatus === 'DONE'
          ? r.nextTaskId
            ? `已完成，並安排 ${nextDate} 再次追蹤`
            : '已完成'
          : nextDate
            ? `已記錄，改到 ${nextDate} 再聯絡`
            : '已記錄，任務維持待處理',
      );
      void qc.invalidateQueries({ queryKey: ['follow-ups'] });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={`記錄關懷：${task.patient.name}`}
      description={`${task.title}・${task.patient.phone}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={save.isPending} onClick={() => save.mutate()}>
            儲存
          </Button>
        </>
      }
    >
      {save.error && <Alert className="mb-3">{errorMessage(save.error)}</Alert>}
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="ct-channel">方式</Label>
            <Select
              id="ct-channel"
              value={channel}
              onChange={(e) => setChannel(e.target.value as FollowUpChannel)}
            >
              {FOLLOW_UP_CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {FOLLOW_UP_CHANNEL_LABELS[c]}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="ct-outcome">結果</Label>
            <Select
              id="ct-outcome"
              value={outcome}
              onChange={(e) => setOutcome(e.target.value as ContactOutcome)}
            >
              {CONTACT_OUTCOMES.map((o) => (
                <option key={o} value={o}>
                  {CONTACT_OUTCOME_LABELS[o]}
                </option>
              ))}
            </Select>
          </div>
        </div>
        <div>
          <Label htmlFor="ct-note">內容與病患回饋</Label>
          <Textarea
            id="ct-note"
            rows={3}
            maxLength={1000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例：入睡時間提前約 30 分鐘，已提醒持續泡腳"
          />
          <p className="mt-1 text-xs text-ink-muted">加密儲存，只有可處理追蹤的人員看得到。</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="ct-next">
              {outcome === 'REACHED' ? '下次追蹤日（選填）' : '改到哪天再聯絡（選填）'}
            </Label>
            <Input
              id="ct-next"
              type="date"
              min={config?.clinic.today}
              value={nextDate}
              onChange={(e) => setNextDate(e.target.value)}
            />
          </div>
          {outcome === 'REACHED' && nextDate && (
            <div>
              <Label htmlFor="ct-next-title">下次追蹤內容</Label>
              <Input
                id="ct-next-title"
                value={nextTitle}
                placeholder="再次追蹤"
                onChange={(e) => setNextTitle(e.target.value)}
              />
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}

export function TaskList({
  query,
  emptyTitle = '沒有任務',
  showPatient = true,
}: {
  query: Partial<FollowUpListQuery>;
  emptyTitle?: string;
  showPatient?: boolean;
}) {
  const can = useCan();
  const toast = useToast();
  const qc = useQueryClient();
  const [contacting, setContacting] = useState<FollowUpTaskItem | null>(null);
  const [skipping, setSkipping] = useState<FollowUpTaskItem | null>(null);
  const [reason, setReason] = useState('');
  const { data, isPending, error } = useQuery({
    queryKey: ['follow-ups', query],
    queryFn: () => api<FollowUpTaskItem[]>(`/follow-ups${queryString(query)}`),
  });
  const skip = useMutation({
    mutationFn: () => api(`/follow-ups/${skipping!.id}/skip`, { method: 'POST', json: { reason } }),
    onSuccess: () => {
      toast('已略過');
      setSkipping(null);
      setReason('');
      void qc.invalidateQueries({ queryKey: ['follow-ups'] });
    },
  });

  if (error) return <Alert>{error.message}</Alert>;
  if (isPending) return <Skeleton className="h-48 w-full" />;
  if (!data.length)
    return (
      <Card>
        <EmptyState title={emptyTitle} />
      </Card>
    );
  const writable = can('follow_up:write');

  return (
    <>
      <Card>
        <ul className="divide-y divide-line">
          {data.map((t) => (
            <li key={t.id} className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  {showPatient && (
                    <Link
                      href={`/patients/${t.patient.id}`}
                      className="font-medium text-jade-700 hover:underline"
                    >
                      {t.patient.name}
                    </Link>
                  )}
                  <span className={cn(!showPatient && 'font-medium')}>{t.title}</span>
                </div>
                <p className="mt-1 flex flex-wrap gap-x-2 text-xs text-ink-muted">
                  <span className={cn('tabular-nums', t.overdue && 'font-medium text-danger')}>
                    {formatDay(t.dueDate)}
                    {t.overdue && '・逾期'}
                  </span>
                  <span>{FOLLOW_UP_CHANNEL_LABELS[t.channel]}</span>
                  <span>{FOLLOW_UP_SOURCE_LABELS[t.source]}</span>
                  {t.carePlan && <span>方案：{t.carePlan.title}</span>}
                  {showPatient && <span className="font-mono">{t.patient.phone}</span>}
                  <span>負責：{t.assignee?.name ?? '未指派'}</span>
                </p>
                {t.contacts.length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {t.contacts.map((c) => (
                      <li key={c.id} className="rounded-md bg-paper px-3 py-1.5 text-xs">
                        <span className="text-ink-muted">
                          {formatDateTime(c.contactedAt)}・{c.staff?.name}・
                          {FOLLOW_UP_CHANNEL_LABELS[c.channel]}・{CONTACT_OUTCOME_LABELS[c.outcome]}
                        </span>
                        {c.note && <p className="mt-0.5 text-ink">{c.note}</p>}
                      </li>
                    ))}
                  </ul>
                )}
                {t.skipReason && (
                  <p className="mt-1 text-xs text-ink-muted">略過原因：{t.skipReason}</p>
                )}
              </div>
              <div className="flex items-center gap-1">
                {t.status !== 'OPEN' ? (
                  <Badge>{FOLLOW_UP_STATUS_LABELS[t.status]}</Badge>
                ) : (
                  writable && (
                    <>
                      <Button size="sm" variant="secondary" onClick={() => setContacting(t)}>
                        <Phone /> 記錄關懷
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label="略過"
                        onClick={() => setSkipping(t)}
                      >
                        <SkipForward />
                      </Button>
                    </>
                  )
                )}
              </div>
            </li>
          ))}
        </ul>
      </Card>
      {contacting && <ContactDialog task={contacting} onClose={() => setContacting(null)} />}
      <Dialog
        open={!!skipping}
        onClose={() => setSkipping(null)}
        title="略過追蹤任務"
        footer={
          <Button disabled={!reason.trim() || skip.isPending} onClick={() => skip.mutate()}>
            略過
          </Button>
        }
      >
        {skip.error && <Alert className="mb-3">{errorMessage(skip.error)}</Alert>}
        <Label htmlFor="skip-reason">原因</Label>
        <Input
          id="skip-reason"
          autoFocus
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="例：病患已回診，當面確認"
        />
      </Dialog>
    </>
  );
}
