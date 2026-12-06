'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  addDays,
  CARE_PLAN_STATUS_LABELS,
  FOLLOW_UP_CHANNEL_LABELS,
  FOLLOW_UP_CHANNELS,
  type CarePlanContent,
  type CarePlanItem,
  type CarePlanTemplateItem,
  type FollowUpChannel,
  type StaffRef,
} from '@yangbenbu/shared';
import { Lock, Pencil, Play, Plus, Square, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, EmptyState, Skeleton } from '@/components/ui/feedback';
import { Select, Textarea } from '@/components/ui/form';
import { Input, Label } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { useClinicConfig } from '@/lib/queries';

const errorMessage = (err: unknown) =>
  err instanceof ApiError ? (err.problem?.errors?.[0]?.message ?? err.message) : '操作失敗';
const lines = (v: string) =>
  v
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h4 className="text-xs font-medium text-ink-muted">{title}</h4>
      <div className="mt-1 text-sm">{children}</div>
    </div>
  );
}

function List({ items }: { items: string[] }) {
  if (!items.length) return <span className="text-ink-muted">—</span>;
  return (
    <ul className="list-inside list-disc space-y-0.5">
      {items.map((i) => (
        <li key={i}>{i}</li>
      ))}
    </ul>
  );
}

const STATUS_TONE = {
  DRAFT: 'ochre',
  ACTIVE: 'jade',
  COMPLETED: 'neutral',
  REVOKED: 'neutral',
} as const;

/** 方案內容編輯：醫師全部可改；健康管理師只能改飲食與生活建議；執行中不能改追蹤節點 */
function PlanEditor({ plan, onClose }: { plan: CarePlanItem; onClose: () => void }) {
  const can = useCan();
  const toast = useToast();
  const qc = useQueryClient();
  const full = can('care_plan:write');
  const nodesEditable = full && plan.status === 'DRAFT';
  const [title, setTitle] = useState(plan.title);
  const [startDate, setStartDate] = useState(plan.startDate);
  const [endDate, setEndDate] = useState(plan.endDate);
  const [c, setC] = useState({
    goals: plan.content.goals,
    treatment: plan.content.treatment,
    dietDo: plan.content.dietDo.join('\n'),
    dietAvoid: plan.content.dietAvoid.join('\n'),
    lifestyle: plan.content.lifestyle.join('\n'),
    afterVisitDays: plan.content.afterVisitDays?.toString() ?? '',
  });
  const [nodes, setNodes] = useState(plan.content.followUps);

  const save = useMutation({
    mutationFn: () => {
      const content: Partial<CarePlanContent> = {
        dietDo: lines(c.dietDo),
        dietAvoid: lines(c.dietAvoid),
        lifestyle: lines(c.lifestyle),
      };
      const body: Record<string, unknown> = {};
      if (full) {
        Object.assign(content, {
          goals: c.goals,
          treatment: c.treatment,
          afterVisitDays: c.afterVisitDays ? Number(c.afterVisitDays) : null,
        });
        if (title !== plan.title) body.title = title;
        if (nodesEditable) {
          content.followUps = nodes;
          if (startDate !== plan.startDate) body.startDate = startDate;
          if (endDate !== plan.endDate) body.endDate = endDate;
        }
      }
      body.content = content;
      return api(`/care-plans/${plan.id}`, { method: 'PATCH', json: body });
    },
    onSuccess: () => {
      toast('調理方案已儲存');
      void qc.invalidateQueries({ queryKey: ['care-plans', plan.patientId] });
      onClose();
    },
  });

  const locked = (
    <span className="ml-1 inline-flex items-center text-xs font-normal text-ink-muted">
      <Lock className="mr-0.5 size-3" />
      醫師填寫
    </span>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      className="max-w-2xl"
      title={`編輯：${plan.title}`}
      description={full ? undefined : '健康管理師可以調整飲食宜忌與生活建議；其他內容由醫師填寫。'}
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
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="sm:col-span-3">
            <Label htmlFor="cp-title">名稱{!full && locked}</Label>
            <Input
              id="cp-title"
              value={title}
              disabled={!full}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="cp-start">開始日</Label>
            <Input
              id="cp-start"
              type="date"
              value={startDate}
              disabled={!nodesEditable}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="cp-end">結束日</Label>
            <Input
              id="cp-end"
              type="date"
              value={endDate}
              disabled={!nodesEditable}
              onChange={(e) => setEndDate(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="cp-after">就診後第幾天關懷{!full && locked}</Label>
            <Input
              id="cp-after"
              type="number"
              min={1}
              max={30}
              placeholder="不設定"
              value={c.afterVisitDays}
              disabled={!full}
              onChange={(e) => setC({ ...c, afterVisitDays: e.target.value })}
            />
          </div>
        </div>
        <div>
          <Label htmlFor="cp-goals">調理目標{!full && locked}</Label>
          <Textarea
            id="cp-goals"
            rows={2}
            value={c.goals}
            disabled={!full}
            onChange={(e) => setC({ ...c, goals: e.target.value })}
          />
        </div>
        <div>
          <Label htmlFor="cp-treat">療程建議{!full && locked}</Label>
          <Textarea
            id="cp-treat"
            rows={2}
            value={c.treatment}
            disabled={!full}
            onChange={(e) => setC({ ...c, treatment: e.target.value })}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="cp-do">飲食宜（每行一項）</Label>
            <Textarea
              id="cp-do"
              rows={3}
              value={c.dietDo}
              onChange={(e) => setC({ ...c, dietDo: e.target.value })}
            />
          </div>
          <div>
            <Label htmlFor="cp-avoid">飲食忌（每行一項）</Label>
            <Textarea
              id="cp-avoid"
              rows={3}
              value={c.dietAvoid}
              onChange={(e) => setC({ ...c, dietAvoid: e.target.value })}
            />
          </div>
        </div>
        <div>
          <Label htmlFor="cp-life">生活建議（每行一項）</Label>
          <Textarea
            id="cp-life"
            rows={3}
            value={c.lifestyle}
            onChange={(e) => setC({ ...c, lifestyle: e.target.value })}
          />
        </div>
        <div>
          <Label>
            追蹤節點
            {!nodesEditable && (
              <span className="ml-1 text-xs font-normal text-ink-muted">
                {plan.status === 'ACTIVE' ? '（執行中不能修改，請另外新增追蹤任務）' : ''}
              </span>
            )}
          </Label>
          <ul className="space-y-2">
            {nodes.map((n, i) => (
              <li key={i} className="grid grid-cols-[5rem_1fr_6rem_auto] items-center gap-2">
                <Input
                  aria-label="第幾天"
                  type="number"
                  min={0}
                  value={n.dayOffset}
                  disabled={!nodesEditable}
                  onChange={(e) =>
                    setNodes(
                      nodes.map((x, j) =>
                        j === i ? { ...x, dayOffset: Number(e.target.value) } : x,
                      ),
                    )
                  }
                />
                <Input
                  aria-label="追蹤內容"
                  value={n.title}
                  disabled={!nodesEditable}
                  onChange={(e) =>
                    setNodes(nodes.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))
                  }
                />
                <Select
                  aria-label="方式"
                  value={n.channel}
                  disabled={!nodesEditable}
                  onChange={(e) =>
                    setNodes(
                      nodes.map((x, j) =>
                        j === i ? { ...x, channel: e.target.value as FollowUpChannel } : x,
                      ),
                    )
                  }
                >
                  {FOLLOW_UP_CHANNELS.map((ch) => (
                    <option key={ch} value={ch}>
                      {FOLLOW_UP_CHANNEL_LABELS[ch]}
                    </option>
                  ))}
                </Select>
                {nodesEditable ? (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="刪除節點"
                    onClick={() => setNodes(nodes.filter((_, j) => j !== i))}
                  >
                    <Trash2 />
                  </Button>
                ) : (
                  <span />
                )}
              </li>
            ))}
          </ul>
          {nodesEditable && (
            <Button
              size="sm"
              variant="ghost"
              className="mt-2"
              onClick={() => setNodes([...nodes, { dayOffset: 7, title: '', channel: 'PHONE' }])}
            >
              <Plus /> 新增節點
            </Button>
          )}
          <p className="mt-1 text-xs text-ink-muted">
            第幾天 = 方案開始後的天數；啟用方案時依節點產生追蹤任務。
          </p>
        </div>
      </div>
    </Dialog>
  );
}

function CreateDialog({
  patientId,
  open,
  onClose,
}: {
  patientId: string;
  open: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const { data: config } = useClinicConfig();
  const today = config?.clinic.today ?? '';
  const { data: templates } = useQuery({
    queryKey: ['care-plan-templates'],
    queryFn: () => api<CarePlanTemplateItem[]>('/care-plan-templates'),
    enabled: open,
  });
  const [templateId, setTemplateId] = useState('');
  const t = templates?.find((x) => x.id === templateId) ?? templates?.filter((x) => x.isActive)[0];
  const [startDate, setStartDate] = useState('');
  const start = startDate || today;
  const create = useMutation({
    mutationFn: () =>
      api<CarePlanItem>(`/patients/${patientId}/care-plans`, {
        method: 'POST',
        json: {
          templateId: t!.id,
          title: t!.name,
          startDate: start,
          endDate: addDays(start, t!.durationWeeks * 7 - 1),
        },
      }),
    onSuccess: () => {
      toast('已建立草稿，可以調整內容後再啟用');
      void qc.invalidateQueries({ queryKey: ['care-plans', patientId] });
      onClose();
    },
  });
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="開立調理方案"
      description="從範本建立草稿，內容可以再依病患調整；啟用後才會產生追蹤任務。"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={!t || !start || create.isPending} onClick={() => create.mutate()}>
            建立草稿
          </Button>
        </>
      }
    >
      {create.error && <Alert className="mb-3">{errorMessage(create.error)}</Alert>}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <Label htmlFor="cp-tpl">範本</Label>
          <Select id="cp-tpl" value={t?.id ?? ''} onChange={(e) => setTemplateId(e.target.value)}>
            {templates
              ?.filter((x) => x.isActive)
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                  {x.description ? `｜${x.description}` : ''}
                </option>
              ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="cp-new-start">開始日</Label>
          <Input
            id="cp-new-start"
            type="date"
            value={start}
            onChange={(e) => setStartDate(e.target.value)}
          />
        </div>
        <div>
          <Label>結束日</Label>
          <p className="flex h-10 items-center text-sm text-ink-muted">
            {t && start ? addDays(start, t.durationWeeks * 7 - 1) : '—'}
          </p>
        </div>
      </div>
    </Dialog>
  );
}

export function CarePlansPanel({ patientId }: { patientId: string }) {
  const can = useCan();
  const toast = useToast();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<CarePlanItem | null>(null);
  const [activating, setActivating] = useState<CarePlanItem | null>(null);
  const [closing, setClosing] = useState<CarePlanItem | null>(null);
  const [assigneeId, setAssigneeId] = useState('');
  const [closeStatus, setCloseStatus] = useState<'COMPLETED' | 'REVOKED'>('COMPLETED');
  const [reason, setReason] = useState('');

  const { data, isPending, error } = useQuery({
    queryKey: ['care-plans', patientId],
    queryFn: () => api<CarePlanItem[]>(`/patients/${patientId}/care-plans`),
  });
  const assignees = useQuery({
    queryKey: ['staff', 'assignees'],
    queryFn: () => api<StaffRef[]>('/staff/assignees'),
    enabled: !!activating,
  });
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['care-plans', patientId] });
    void qc.invalidateQueries({ queryKey: ['follow-ups'] });
  };
  const activate = useMutation({
    mutationFn: () =>
      api<CarePlanItem>(`/care-plans/${activating!.id}/activate`, {
        method: 'POST',
        json: { assigneeId: assigneeId || assignees.data?.[0]?.id },
      }),
    onSuccess: (p) => {
      toast(`方案已啟用，已建立 ${p.tasks.total} 筆追蹤任務`);
      setActivating(null);
      invalidate();
    },
  });
  const close = useMutation({
    mutationFn: () =>
      api(`/care-plans/${closing!.id}/close`, {
        method: 'POST',
        json: { status: closeStatus, reason: reason || null },
      }),
    onSuccess: () => {
      toast(closeStatus === 'COMPLETED' ? '方案已完成' : '方案已中止');
      setClosing(null);
      setReason('');
      invalidate();
    },
  });

  if (error) return <Alert>{error.message}</Alert>;
  if (isPending) return <Skeleton className="h-64 w-full" />;
  const canEdit = can('care_plan:write') || can('care_plan:write_lifestyle');

  return (
    <div className="space-y-4">
      {can('care_plan:write') && (
        <div className="flex justify-end">
          <Button variant="secondary" onClick={() => setCreating(true)}>
            <Plus /> 開立調理方案
          </Button>
        </div>
      )}
      {data.length === 0 && (
        <Card>
          <EmptyState title="尚無調理方案" />
        </Card>
      )}
      {data.map((p) => (
        <Card key={p.id}>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-semibold">{p.title}</h3>
                <Badge tone={STATUS_TONE[p.status]}>{CARE_PLAN_STATUS_LABELS[p.status]}</Badge>
              </div>
              <p className="mt-1 text-xs text-ink-muted">
                {p.startDate} – {p.endDate}
                {p.createdBy && `・${p.createdBy.name} 開立`}
                {p.assignee && `・追蹤：${p.assignee.name}`}
                {p.tasks.total > 0 && `・追蹤任務 ${p.tasks.done}/${p.tasks.total} 完成`}
                {p.closeReason && `・${p.closeReason}`}
              </p>
            </div>
            <div className="flex flex-wrap gap-1">
              {canEdit && (p.status === 'DRAFT' || p.status === 'ACTIVE') && (
                <Button size="sm" variant="ghost" onClick={() => setEditing(p)}>
                  <Pencil /> 編輯
                </Button>
              )}
              {can('care_plan:write') && p.status === 'DRAFT' && (
                <Button size="sm" onClick={() => setActivating(p)}>
                  <Play /> 啟用
                </Button>
              )}
              {can('care_plan:write') && (p.status === 'DRAFT' || p.status === 'ACTIVE') && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setCloseStatus(p.status === 'ACTIVE' ? 'COMPLETED' : 'REVOKED');
                    setClosing(p);
                  }}
                >
                  <Square /> 結束
                </Button>
              )}
            </div>
          </div>
          <div className="grid gap-4 px-5 py-4 md:grid-cols-2">
            <Section title="調理目標">{p.content.goals || '—'}</Section>
            <Section title="療程建議">{p.content.treatment || '—'}</Section>
            <Section title="飲食宜">
              <List items={p.content.dietDo} />
            </Section>
            <Section title="飲食忌">
              <List items={p.content.dietAvoid} />
            </Section>
            <Section title="生活建議">
              <List items={p.content.lifestyle} />
            </Section>
            <Section title="追蹤節點">
              {p.content.followUps.length ? (
                <ul className="space-y-0.5">
                  {p.content.followUps.map((n, i) => (
                    <li key={i}>
                      <span className="tabular-nums text-ink-muted">第 {n.dayOffset} 天</span>
                      <span className="mx-1" />
                      {n.title}
                      <span className="ml-1 text-xs text-ink-muted">
                        （{FOLLOW_UP_CHANNEL_LABELS[n.channel]}）
                      </span>
                    </li>
                  ))}
                  {p.content.afterVisitDays && (
                    <li className="text-ink-muted">
                      每次就診後第 {p.content.afterVisitDays} 天電話關懷
                    </li>
                  )}
                </ul>
              ) : (
                '—'
              )}
            </Section>
          </div>
        </Card>
      ))}

      <CreateDialog patientId={patientId} open={creating} onClose={() => setCreating(false)} />
      {editing && <PlanEditor plan={editing} onClose={() => setEditing(null)} />}

      <Dialog
        open={!!activating}
        onClose={() => setActivating(null)}
        title="啟用調理方案"
        description={
          activating && `將依 ${activating.content.followUps.length} 個追蹤節點建立追蹤任務。`
        }
        footer={
          <Button
            disabled={activate.isPending || !assignees.data?.length}
            onClick={() => activate.mutate()}
          >
            啟用
          </Button>
        }
      >
        {activate.error && <Alert className="mb-3">{errorMessage(activate.error)}</Alert>}
        <Label htmlFor="cp-assignee">追蹤負責人</Label>
        <Select
          id="cp-assignee"
          value={assigneeId || assignees.data?.[0]?.id || ''}
          onChange={(e) => setAssigneeId(e.target.value)}
        >
          {assignees.data?.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      </Dialog>

      <Dialog
        open={!!closing}
        onClose={() => setClosing(null)}
        title="結束調理方案"
        description="未完成的追蹤任務會改為略過。"
        footer={
          <Button
            variant={closeStatus === 'REVOKED' ? 'danger' : 'primary'}
            disabled={close.isPending}
            onClick={() => close.mutate()}
          >
            確定
          </Button>
        }
      >
        {close.error && <Alert className="mb-3">{errorMessage(close.error)}</Alert>}
        <div className="space-y-3">
          <Select
            aria-label="結束方式"
            value={closeStatus}
            onChange={(e) => setCloseStatus(e.target.value as 'COMPLETED' | 'REVOKED')}
          >
            {closing?.status === 'ACTIVE' && <option value="COMPLETED">已完成</option>}
            <option value="REVOKED">中止</option>
          </Select>
          <Input
            aria-label="原因"
            placeholder="原因（選填）"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      </Dialog>
    </div>
  );
}
