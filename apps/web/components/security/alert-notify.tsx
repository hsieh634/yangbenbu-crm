'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ALERT_CHANNEL_LABELS,
  ALERT_NOTIFICATION_STATUS_LABELS,
  ALERT_NOTIFY_MAX_EMAILS,
  WEBHOOK_KIND_LABELS,
  type AlertNotificationItem,
  type AlertNotificationStatus,
  type AlertNotifySettings,
} from '@yangbenbu/shared';
import { BellRing, Mail, Send, Webhook } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, EmptyState, Skeleton } from '@/components/ui/feedback';
import { Textarea } from '@/components/ui/form';
import { FieldError, Input, Label } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { formatDateTime } from '@/lib/utils';

export const NOTIFY_SETTINGS_KEY = ['security-notify', 'settings'] as const;
export const NOTIFY_HISTORY_KEY = ['security-notify', 'history'] as const;

const STATUS_TONE: Record<AlertNotificationStatus, 'jade' | 'danger' | 'neutral' | 'ochre'> = {
  QUEUED: 'ochre',
  SENT: 'jade',
  SIMULATED: 'neutral',
  FAILED: 'danger',
  SKIPPED: 'neutral',
};

export function NotificationStatusBadge({ status }: { status: AlertNotificationStatus }) {
  return <Badge tone={STATUS_TONE[status]}>{ALERT_NOTIFICATION_STATUS_LABELS[status]}</Badge>;
}

function errorText(err: Error | null): string | undefined {
  if (!err) return undefined;
  return err instanceof ApiError ? (err.problem?.errors?.[0]?.message ?? err.message) : err.message;
}

function SettingsDialog({
  open,
  settings,
  onClose,
}: {
  open: boolean;
  settings: AlertNotifySettings;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  // 父層以 key 重新掛載，開啟時帶入目前的設定
  const [emails, setEmails] = useState(settings.emails.join('\n'));
  const [webhookUrl, setWebhookUrl] = useState('');
  const [removeWebhook, setRemoveWebhook] = useState(false);
  const save = useMutation({
    mutationFn: () =>
      api<AlertNotifySettings>('/security/notify/settings', {
        method: 'PUT',
        json: {
          emails: emails.split(/[\n,，;；\s]+/),
          ...(webhookUrl.trim()
            ? { webhookUrl: webhookUrl.trim() }
            : removeWebhook
              ? { webhookUrl: '' }
              : {}),
        },
      }),
    onSuccess: (r) => {
      qc.setQueryData(NOTIFY_SETTINGS_KEY, r);
      toast('已更新通知設定');
      onClose();
    },
  });
  const error = errorText(save.error);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="告警通知設定"
      description="偵測到新的異常存取時，系統會寄 Email 或送訊息到團隊的聊天頻道。通知只包含告警種類、員工、時段與次數，不含病患資料。"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending}>
            儲存
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <Label htmlFor="notify-emails">
            通知 Email（一行一個，最多 {ALERT_NOTIFY_MAX_EMAILS} 個）
          </Label>
          <Textarea
            id="notify-emails"
            rows={3}
            value={emails}
            placeholder={'owner@clinic.example\nit@clinic.example'}
            onChange={(e) => setEmails(e.target.value)}
          />
          {!settings.emailServerConfigured && !settings.simulated && (
            <p className="mt-1 text-xs text-ink-muted">
              伺服器尚未設定寄信（SMTP_URL），Email 通知會先略過，請參考部署文件設定。
            </p>
          )}
        </div>
        <div>
          <Label htmlFor="notify-webhook">Webhook 網址</Label>
          {settings.webhook && !removeWebhook && (
            <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
              <span className="text-ink-muted">
                目前：{WEBHOOK_KIND_LABELS[settings.webhook.kind]}（{settings.webhook.host}）
              </span>
              <button
                type="button"
                className="text-danger hover:underline"
                onClick={() => setRemoveWebhook(true)}
              >
                移除
              </button>
            </div>
          )}
          {removeWebhook && (
            <p className="mb-2 text-sm text-danger">
              儲存後將移除 Webhook。
              <button
                type="button"
                className="ml-2 text-ink-muted hover:underline"
                onClick={() => setRemoveWebhook(false)}
              >
                復原
              </button>
            </p>
          )}
          <Input
            id="notify-webhook"
            type="url"
            inputMode="url"
            autoComplete="off"
            className="font-mono"
            value={webhookUrl}
            placeholder={
              settings.webhook ? '輸入新網址以更換' : 'https://hooks.slack.com/services/…'
            }
            onChange={(e) => setWebhookUrl(e.target.value)}
          />
          <p className="mt-1 text-xs text-ink-muted">
            支援 Slack、Discord、Google Chat 的 Incoming Webhook，其他網址會收到 JSON
            格式。網址含金鑰，儲存後只顯示主機名稱。
          </p>
        </div>
        <FieldError>{error}</FieldError>
      </div>
    </Dialog>
  );
}

/** 安全告警頁的通知設定卡片 */
export function AlertNotifyCard() {
  const can = useCan();
  const canManage = can('settings:manage');
  const qc = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const { data, isPending, error } = useQuery({
    queryKey: NOTIFY_SETTINGS_KEY,
    queryFn: () => api<AlertNotifySettings>('/security/notify/settings'),
  });
  const test = useMutation({
    mutationFn: () => api<{ queued: number }>('/security/notify/test', { method: 'POST' }),
    onSuccess: (r) => {
      toast(`已送出 ${r.queued} 則測試通知，約一分鐘內會收到`);
      void qc.invalidateQueries({ queryKey: NOTIFY_HISTORY_KEY });
    },
  });

  return (
    <Card className="p-4 text-sm">
      <div className="flex items-center gap-2">
        <BellRing className="size-4 text-jade-700" aria-hidden />
        <p className="font-medium text-ink">通知</p>
        {data?.simulated && <Badge tone="neutral">示範站：模擬送出</Badge>}
      </div>
      {error && <Alert className="mt-2">{error.message}</Alert>}
      {isPending && <Skeleton className="mt-2 h-12 w-full" />}
      {data && (
        <ul className="mt-2 space-y-1.5 text-ink-muted">
          <li className="flex items-start gap-2">
            <Mail className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">
              {data.emails.length ? data.emails.join('、') : '未設定 Email'}
            </span>
          </li>
          <li className="flex items-start gap-2">
            <Webhook className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">
              {data.webhook
                ? `${WEBHOOK_KIND_LABELS[data.webhook.kind]}（${data.webhook.host}）`
                : '未設定 Webhook'}
            </span>
          </li>
        </ul>
      )}
      {test.error && <Alert className="mt-2">{errorText(test.error)}</Alert>}
      {canManage && data && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
            設定
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => test.mutate()}
            disabled={test.isPending || (!data.emails.length && !data.webhook)}
          >
            <Send className="size-4" />
            傳送測試通知
          </Button>
        </div>
      )}
      {data && (
        <SettingsDialog
          key={editing ? 'open' : 'closed'}
          open={editing}
          settings={data}
          onClose={() => setEditing(false)}
        />
      )}
    </Card>
  );
}

/** 通知紀錄（最近 30 筆） */
export function NotificationHistory() {
  const { data, isPending, error } = useQuery({
    queryKey: NOTIFY_HISTORY_KEY,
    queryFn: () => api<AlertNotificationItem[]>('/security/notify/history'),
    refetchInterval: (q) => (q.state.data?.some((n) => n.status === 'QUEUED') ? 10_000 : false),
  });
  if (error) return <Alert>{error.message}</Alert>;
  if (isPending)
    return (
      <div className="space-y-2">
        {Array.from({ length: 3 }, (_, i) => (
          <Skeleton key={i} className="h-16 w-full" />
        ))}
      </div>
    );
  if (!data.length)
    return (
      <Card>
        <EmptyState title="還沒有通知紀錄">
          設定通知對象後，新的告警會在這裡留下發送紀錄。
        </EmptyState>
      </Card>
    );
  return (
    <Card className="divide-y divide-line">
      {data.map((n) => (
        <div key={n.id} className="flex flex-wrap items-start justify-between gap-2 p-4 text-sm">
          <div className="min-w-0">
            <p className="font-medium text-ink">{n.subject}</p>
            <p className="mt-0.5 break-words text-xs text-ink-muted">
              {ALERT_CHANNEL_LABELS[n.channel]} → {n.target} · {formatDateTime(n.createdAt)}
              {n.attempts > 1 && ` · 已嘗試 ${n.attempts} 次`}
            </p>
            {n.lastError && n.status !== 'SENT' && (
              <p className="mt-0.5 break-words text-xs text-danger">{n.lastError}</p>
            )}
          </div>
          <NotificationStatusBadge status={n.status} />
        </div>
      ))}
    </Card>
  );
}
