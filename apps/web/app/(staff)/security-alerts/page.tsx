'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AFTER_HOURS,
  ALERT_CHANNEL_LABELS,
  ROLE_LABELS,
  SECURITY_ALERT_KIND_LABELS,
  SECURITY_ALERT_THRESHOLDS,
  SECURITY_ALERT_WINDOW_MINUTES,
  type Role,
  type SecurityAlertItem,
  type SecurityAlertStatus,
} from '@yangbenbu/shared';
import { CheckCircle2, RefreshCw, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { RequirePermission } from '@/components/shell/guards';
import { SECURITY_ALERT_SUMMARY_KEY } from '@/components/shell/sidebar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, EmptyState, PageHeader, Skeleton } from '@/components/ui/feedback';
import { Textarea } from '@/components/ui/form';
import { Label } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import {
  AlertNotifyCard,
  NOTIFY_HISTORY_KEY,
  NotificationHistory,
  NotificationStatusBadge,
} from '@/components/security/alert-notify';
import { api, queryString } from '@/lib/api';
import { AUDIT_ACTION_LABELS } from '@/lib/labels';
import { formatDateTime, formatTime } from '@/lib/utils';

type Tab = SecurityAlertStatus | '' | 'notifications';
const TABS: { value: Tab; label: string }[] = [
  { value: 'OPEN', label: '待處理' },
  { value: 'ACKNOWLEDGED', label: '已確認' },
  { value: '', label: '全部' },
  { value: 'notifications', label: '通知紀錄' },
];

const RULES = [
  `${SECURITY_ALERT_WINDOW_MINUTES} 分鐘內查看 ${SECURITY_ALERT_THRESHOLDS.bulkPatients} 位以上不同病患`,
  `深夜 ${AFTER_HOURS.fromHour}:00–0${AFTER_HOURS.toHour}:00 查看 ${SECURITY_ALERT_THRESHOLDS.afterHoursPatients} 位以上病患`,
  `${SECURITY_ALERT_WINDOW_MINUTES} 分鐘內 ${SECURITY_ALERT_THRESHOLDS.denied} 次以上嘗試無權限的操作`,
  '連續登入失敗導致帳號被鎖定',
];

function AcknowledgeDialog({
  alert,
  onClose,
}: {
  alert: SecurityAlertItem | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState('');
  const ack = useMutation({
    mutationFn: () =>
      api(`/security/alerts/${alert!.id}/acknowledge`, { method: 'POST', json: { note } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['security-alerts'] });
      toast('已確認這筆告警');
      setNote('');
      onClose();
    },
  });
  return (
    <Dialog
      open={!!alert}
      onClose={onClose}
      title="確認告警"
      description="確認後這筆告警會移到「已確認」。建議寫下查證結果，方便日後稽核。"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button onClick={() => ack.mutate()} disabled={ack.isPending}>
            確認
          </Button>
        </>
      }
    >
      {ack.error && <Alert className="mb-3">{ack.error.message}</Alert>}
      <Label htmlFor="ack-note">查證結果（選填）</Label>
      <Textarea
        id="ack-note"
        rows={3}
        maxLength={500}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="例如：已與當事人確認，是整理回診名單"
      />
    </Dialog>
  );
}

function AlertCard({ a, onAck }: { a: SecurityAlertItem; onAck: () => void }) {
  const actions = Object.entries(a.details?.actions ?? {});
  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert
              className={a.status === 'OPEN' ? 'size-4 text-danger' : 'size-4 text-ink-muted'}
              aria-hidden
            />
            <h3 className="font-medium text-ink">{SECURITY_ALERT_KIND_LABELS[a.kind]}</h3>
            {a.status === 'OPEN' ? (
              <Badge tone="danger">待處理</Badge>
            ) : (
              <Badge tone="jade">已確認</Badge>
            )}
          </div>
          <p className="mt-1.5 text-sm text-ink">
            <span className="font-medium">{a.actor.name}</span>
            {a.actor.role && (
              <span className="ml-1 text-ink-muted">（{ROLE_LABELS[a.actor.role as Role]}）</span>
            )}
            {a.summary}
          </p>
          <p className="mt-1 font-mono text-xs text-ink-muted">
            {formatDateTime(a.windowStart)}–{formatTime(a.windowEnd)}
            {a.details?.ips?.length ? ` · IP：${a.details.ips.join('、')}` : ''}
          </p>
        </div>
        {a.status === 'OPEN' && (
          <Button size="sm" variant="secondary" onClick={onAck}>
            <CheckCircle2 className="size-4" />
            確認
          </Button>
        )}
      </div>

      {actions.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5" aria-label="這段時間的動作">
          {actions.map(([action, n]) => (
            <li key={action} className="rounded-md bg-paper px-2 py-1 text-xs text-ink-muted">
              {AUDIT_ACTION_LABELS[action] ?? action} × {n}
            </li>
          ))}
        </ul>
      )}

      {a.notifications.length > 0 && (
        <ul
          className="mt-3 flex flex-wrap items-center gap-2 text-xs text-ink-muted"
          aria-label="通知"
        >
          {a.notifications.map((n) => (
            <li key={n.channel} className="flex items-center gap-1">
              {ALERT_CHANNEL_LABELS[n.channel]}
              <NotificationStatusBadge status={n.status} />
            </li>
          ))}
        </ul>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-sm">
        <Link
          href={`/audit${queryString({ actor: a.actor.id, actorName: a.actor.name })}`}
          className="text-jade-700 hover:underline"
        >
          查看 {a.actor.name} 的稽核紀錄
        </Link>
        {a.status === 'ACKNOWLEDGED' && (
          <span className="text-xs text-ink-muted">
            {a.acknowledgedBy} 於 {formatDateTime(a.acknowledgedAt!)} 確認
            {a.note && `：${a.note}`}
          </span>
        )}
      </div>
    </Card>
  );
}

function SecurityAlerts() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('OPEN');
  const status = tab === 'notifications' ? undefined : tab;
  const [acking, setAcking] = useState<SecurityAlertItem | null>(null);
  const { data, isPending, error } = useQuery({
    queryKey: ['security-alerts', 'list', status],
    queryFn: () => api<SecurityAlertItem[]>(`/security/alerts${queryString({ status })}`),
    enabled: tab !== 'notifications',
  });
  const scan = useMutation({
    mutationFn: () => api<{ created: number }>('/security/alerts/scan', { method: 'POST' }),
    onSuccess: (r) => {
      void queryClient.invalidateQueries({ queryKey: ['security-alerts'] });
      void queryClient.invalidateQueries({ queryKey: SECURITY_ALERT_SUMMARY_KEY });
      void queryClient.invalidateQueries({ queryKey: NOTIFY_HISTORY_KEY });
      toast(r.created ? `發現 ${r.created} 筆新告警` : '沒有新的異常');
    },
  });

  return (
    <>
      <PageHeader
        title="安全告警"
        description="系統每 5 分鐘檢查稽核紀錄，發現不尋常的存取就列在這裡，並依設定通知管理者。告警只記錄人員、時間與次數；要知道看了哪些病患，請點進稽核紀錄。"
        actions={
          <Button variant="secondary" onClick={() => scan.mutate()} disabled={scan.isPending}>
            <RefreshCw className={scan.isPending ? 'size-4 animate-spin' : 'size-4'} />
            立即檢查
          </Button>
        }
      />

      <div className="mb-5 grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
        <Card className="bg-paper/60 p-4 text-sm text-ink-muted">
          <p className="font-medium text-ink">會產生告警的情況</p>
          <ul className="mt-1.5 grid gap-1 sm:grid-cols-2">
            {RULES.map((r) => (
              <li key={r}>・{r}</li>
            ))}
          </ul>
        </Card>
        <AlertNotifyCard />
      </div>

      <div className="mb-4 flex flex-wrap gap-2" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.value}
            role="tab"
            aria-selected={tab === t.value}
            onClick={() => setTab(t.value)}
            className={
              tab === t.value
                ? 'rounded-full bg-jade-700 px-3 py-1.5 text-sm text-white'
                : 'rounded-full border border-line bg-surface px-3 py-1.5 text-sm text-ink-muted hover:text-ink'
            }
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && <Alert className="mb-4">{error.message}</Alert>}
      {scan.error && <Alert className="mb-4">{scan.error.message}</Alert>}

      {tab === 'notifications' ? (
        <NotificationHistory />
      ) : (
        <div className="space-y-3">
          {isPending &&
            Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-32 w-full" />)}
          {data?.map((a) => (
            <AlertCard key={a.id} a={a} onAck={() => setAcking(a)} />
          ))}
          {data && data.length === 0 && (
            <Card>
              <EmptyState title={tab === 'OPEN' ? '沒有待處理的告警' : '沒有告警'}>
                {tab === 'OPEN' && '目前沒有偵測到不尋常的存取。'}
              </EmptyState>
            </Card>
          )}
        </div>
      )}

      <AcknowledgeDialog
        alert={acking}
        onClose={() => {
          setAcking(null);
          void queryClient.invalidateQueries({ queryKey: SECURITY_ALERT_SUMMARY_KEY });
        }}
      />
    </>
  );
}

export default function SecurityAlertsPage() {
  return (
    <RequirePermission permission="audit:read">
      <SecurityAlerts />
    </RequirePermission>
  );
}
