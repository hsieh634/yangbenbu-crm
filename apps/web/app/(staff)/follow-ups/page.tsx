'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FOLLOW_UP_CHANNEL_LABELS,
  FOLLOW_UP_CHANNELS,
  type FollowUpChannel,
  type FollowUpCounts,
  type FollowUpListQuery,
  type PatientSummary,
} from '@yangbenbu/shared';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { TaskList } from '@/components/follow-ups/task-list';
import { PatientPicker } from '@/components/patients/patient-picker';
import { RequirePermission } from '@/components/shell/guards';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Alert, PageHeader } from '@/components/ui/feedback';
import { Select } from '@/components/ui/form';
import { Input, Label } from '@/components/ui/input';
import { Tabs } from '@/components/ui/tabs';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { useClinicConfig } from '@/lib/queries';
import { cn } from '@/lib/utils';

type View = FollowUpListQuery['view'];

function NewTaskDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { data: config } = useClinicConfig();
  const [patient, setPatient] = useState<PatientSummary | null>(null);
  const [title, setTitle] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [channel, setChannel] = useState<FollowUpChannel>('PHONE');
  const create = useMutation({
    mutationFn: () =>
      api('/follow-ups', {
        method: 'POST',
        json: { patientId: patient!.id, title, dueDate: dueDate || config!.clinic.today, channel },
      }),
    onSuccess: () => {
      toast('已建立追蹤任務');
      void qc.invalidateQueries({ queryKey: ['follow-ups'] });
      setPatient(null);
      setTitle('');
      onClose();
    },
  });
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="新增追蹤任務"
      footer={
        <Button
          disabled={!patient || !title.trim() || create.isPending}
          onClick={() => create.mutate()}
        >
          建立
        </Button>
      }
    >
      {create.error && (
        <Alert className="mb-3">
          {create.error instanceof ApiError ? create.error.message : '建立失敗'}
        </Alert>
      )}
      <div className="space-y-4">
        <div>
          <Label>病患</Label>
          <PatientPicker value={patient} onChange={setPatient} />
        </div>
        <div>
          <Label htmlFor="nt-title">追蹤內容</Label>
          <Input
            id="nt-title"
            value={title}
            maxLength={100}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例：詢問服藥後腸胃狀況"
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="nt-date">預定日</Label>
            <Input
              id="nt-date"
              type="date"
              min={config?.clinic.today}
              value={dueDate || config?.clinic.today || ''}
              onChange={(e) => setDueDate(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="nt-channel">方式</Label>
            <Select
              id="nt-channel"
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
        </div>
      </div>
    </Dialog>
  );
}

function FollowUps() {
  const can = useCan();
  const [view, setView] = useState<View>('today');
  const [assignee, setAssignee] = useState<'me' | 'all'>(can('follow_up:write') ? 'me' : 'all');
  const [creating, setCreating] = useState(false);
  const { data: counts } = useQuery({
    queryKey: ['follow-ups', 'counts', assignee],
    queryFn: () => api<FollowUpCounts>(`/follow-ups/counts?assignee=${assignee}`),
  });

  return (
    <>
      <PageHeader
        title="診後追蹤"
        description="由調理方案、就診完成、療程到期自動產生，也可以手動新增"
        actions={
          can('follow_up:write') && (
            <Button onClick={() => setCreating(true)}>
              <Plus /> 新增任務
            </Button>
          )
        }
      />
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <Tabs
          value={view}
          onChange={setView}
          tabs={[
            { value: 'today', label: '今日待辦', count: counts?.today },
            { value: 'overdue', label: '逾期', count: counts?.overdue },
            { value: 'upcoming', label: '30 天內', count: counts?.upcoming },
            { value: 'done', label: '已完成' },
          ]}
        />
        <div
          className="flex rounded-lg border border-line p-0.5 text-sm"
          role="group"
          aria-label="負責人"
        >
          {(['me', 'all'] as const).map((a) => (
            <button
              key={a}
              type="button"
              aria-pressed={assignee === a}
              onClick={() => setAssignee(a)}
              className={cn(
                'rounded-md px-3 py-1',
                assignee === a ? 'bg-jade-700 text-white' : 'text-ink-muted',
              )}
            >
              {a === 'me' ? '我負責的' : '全部'}
            </button>
          ))}
        </div>
      </div>
      <TaskList
        query={{ view, assignee }}
        emptyTitle={
          view === 'overdue'
            ? '沒有逾期的任務'
            : view === 'today'
              ? '今天沒有待辦的追蹤'
              : '沒有任務'
        }
      />
      <NewTaskDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

export default function FollowUpsPage() {
  return (
    <RequirePermission permission="follow_up:read">
      <FollowUps />
    </RequirePermission>
  );
}
