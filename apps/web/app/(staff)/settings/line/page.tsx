'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MESSAGE_KIND_LABELS,
  MESSAGE_STATUS_LABELS,
  type LineSettings,
  type LineSettingsInput,
  type OutboundMessageItem,
} from '@yangbenbu/shared';
import { Copy, ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { RequirePermission } from '@/components/shell/guards';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, EmptyState, PageHeader, Skeleton } from '@/components/ui/feedback';
import { FieldError, Input, Label } from '@/components/ui/input';
import { Table, Td, Th } from '@/components/ui/table';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { formatDateTime } from '@/lib/utils';

const STATUS_TONE = {
  QUEUED: 'neutral',
  SENT: 'jade',
  SIMULATED: 'jade',
  FAILED: 'danger',
  SKIPPED: 'neutral',
} as const;

function CopyField({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  return (
    <div>
      <p className="text-xs text-ink-muted">{label}</p>
      <div className="mt-1 flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md bg-paper px-2 py-1.5 text-xs">
          {value}
        </code>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`複製${label}`}
          onClick={() => void navigator.clipboard.writeText(value).then(() => toast('已複製'))}
        >
          <Copy />
        </Button>
      </div>
    </div>
  );
}

function SettingsForm({ settings, demoMode }: { settings: LineSettings; demoMode: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState({
    lineLoginChannelId: settings.lineLoginChannelId ?? '',
    liffId: settings.liffId ?? '',
    channelSecret: '',
    accessToken: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => {
      const body: LineSettingsInput = {
        lineLoginChannelId: form.lineLoginChannelId,
        liffId: form.liffId,
      };
      // 金鑰只寫不讀：有輸入才更新
      if (form.channelSecret) body.channelSecret = form.channelSecret;
      if (form.accessToken) body.accessToken = form.accessToken;
      return api<LineSettings>('/clinic/line', { method: 'PUT', json: body });
    },
    onSuccess: (s) => {
      toast('已儲存 LINE 設定');
      qc.setQueryData(['clinic-line'], s);
      setForm((f) => ({ ...f, channelSecret: '', accessToken: '' }));
    },
    onError: (err) => {
      if (err instanceof ApiError && err.problem?.errors)
        setErrors(Object.fromEntries(err.problem.errors.map((e) => [e.path, e.message])));
    },
  });
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setErrors({});
    save.mutate();
  };
  const origin = typeof window === 'undefined' ? '' : window.location.origin;

  return (
    <div className="grid gap-6 xl:grid-cols-[3fr_2fr]">
      <Card>
        <CardHeader>
          <CardTitle>連線設定</CardTitle>
        </CardHeader>
        <CardContent>
          {demoMode && (
            <Alert className="mb-4 bg-ochre-100 text-ochre-700">
              示範站不開放修改：所有試用者共用這組設定，病患端目前以「模擬 LINE 登入」示範。
            </Alert>
          )}
          <form onSubmit={onSubmit} className="space-y-5" noValidate>
            <fieldset disabled={demoMode} className="space-y-5">
              <legend className="mb-1 text-sm font-medium">LINE Login channel（病患登入）</legend>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <Label htmlFor="channelId">Channel ID</Label>
                  <Input
                    id="channelId"
                    inputMode="numeric"
                    value={form.lineLoginChannelId}
                    aria-invalid={!!errors.lineLoginChannelId}
                    onChange={(e) => setForm({ ...form, lineLoginChannelId: e.target.value })}
                  />
                  <FieldError>{errors.lineLoginChannelId}</FieldError>
                </div>
                <div>
                  <Label htmlFor="liffId">LIFF ID</Label>
                  <Input
                    id="liffId"
                    placeholder="1234567890-AbCdEfGh"
                    value={form.liffId}
                    aria-invalid={!!errors.liffId}
                    onChange={(e) => setForm({ ...form, liffId: e.target.value })}
                  />
                  <FieldError>{errors.liffId}</FieldError>
                </div>
              </div>
            </fieldset>
            <fieldset disabled={demoMode} className="space-y-4">
              <legend className="mb-1 text-sm font-medium">
                Messaging API channel（官方帳號推播）
              </legend>
              <div>
                <Label htmlFor="secret">
                  Channel secret {settings.hasChannelSecret && <Badge tone="jade">已設定</Badge>}
                </Label>
                <Input
                  id="secret"
                  type="password"
                  autoComplete="off"
                  placeholder={settings.hasChannelSecret ? '已設定，輸入新值才會更新' : ''}
                  value={form.channelSecret}
                  aria-invalid={!!errors.channelSecret}
                  onChange={(e) => setForm({ ...form, channelSecret: e.target.value })}
                />
                <FieldError>{errors.channelSecret}</FieldError>
              </div>
              <div>
                <Label htmlFor="token">
                  Channel access token{' '}
                  {settings.hasAccessToken && <Badge tone="jade">已設定</Badge>}
                </Label>
                <Input
                  id="token"
                  type="password"
                  autoComplete="off"
                  placeholder={settings.hasAccessToken ? '已設定，輸入新值才會更新' : ''}
                  value={form.accessToken}
                  onChange={(e) => setForm({ ...form, accessToken: e.target.value })}
                />
                <p className="mt-1.5 text-xs text-ink-muted">
                  金鑰加密儲存，之後不會再顯示。未設定 access token 時訊息不會送出。
                </p>
              </div>
            </fieldset>
            {save.error && !(save.error instanceof ApiError && save.error.problem?.errors) && (
              <Alert>{save.error.message}</Alert>
            )}
            {!demoMode && (
              <Button type="submit" disabled={save.isPending}>
                儲存
              </Button>
            )}
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>貼到 LINE Developers 的網址</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <CopyField label="LIFF Endpoint URL" value={`${origin}${settings.liffPath}`} />
          <CopyField label="Webhook URL" value={`${origin}${settings.webhookPath}`} />
          <p className="text-xs text-ink-muted">
            LIFF 的 Scope 需勾選 openid 與 profile。詳細步驟見部署文件「LINE 設定」一節。
          </p>
          <Link
            href={settings.liffPath}
            target="_blank"
            className="inline-flex items-center gap-1.5 text-sm text-jade-700 hover:underline"
          >
            <ExternalLink className="size-4" /> 開啟病患端（我的養本簿）
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}

function MessageLog() {
  const { data, isPending, error } = useQuery({
    queryKey: ['line-messages'],
    queryFn: () => api<OutboundMessageItem[]>('/line/messages?limit=100'),
    refetchInterval: 30_000,
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          訊息紀錄
          <span className="ml-2 text-xs font-normal text-ink-muted">最近 100 則</span>
        </CardTitle>
      </CardHeader>
      {error ? (
        <Alert className="m-4">{error.message}</Alert>
      ) : isPending ? (
        <Skeleton className="m-4 h-40" />
      ) : data.length === 0 ? (
        <EmptyState title="還沒有訊息">
          預約提醒每天傍晚自動排入；發送問卷、傳送關懷訊息也會出現在這裡。
        </EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>建立時間</Th>
              <Th>病患</Th>
              <Th>類型</Th>
              <Th className="w-1/2">內容</Th>
              <Th>狀態</Th>
            </tr>
          </thead>
          <tbody>
            {data.map((m) => (
              <tr key={m.id}>
                <Td className="whitespace-nowrap text-ink-muted">{formatDateTime(m.createdAt)}</Td>
                <Td className="whitespace-nowrap">
                  <Link href={`/patients/${m.patient.id}`} className="hover:underline">
                    {m.patient.name}
                  </Link>
                </Td>
                <Td className="whitespace-nowrap">{MESSAGE_KIND_LABELS[m.kind]}</Td>
                <Td>
                  <p className="line-clamp-2 whitespace-pre-line">{m.body}</p>
                  {m.lastError && <p className="mt-1 text-xs text-danger">{m.lastError}</p>}
                </Td>
                <Td className="whitespace-nowrap">
                  <Badge tone={STATUS_TONE[m.status]}>{MESSAGE_STATUS_LABELS[m.status]}</Badge>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

export default function LineSettingsPage() {
  const settings = useQuery({
    queryKey: ['clinic-line'],
    queryFn: () => api<LineSettings>('/clinic/line'),
  });
  const options = useQuery({
    queryKey: ['auth', 'options'],
    queryFn: () => api<{ demoMode: boolean }>('/auth/options'),
    staleTime: Infinity,
  });
  return (
    <RequirePermission permission="settings:manage">
      <PageHeader
        title="LINE 設定與訊息"
        description="病患透過診所 LINE 官方帳號使用「我的養本簿」，並收到預約、療程、問卷提醒。"
      />
      <div className="space-y-6">
        {settings.error ? (
          <Alert>{settings.error.message}</Alert>
        ) : settings.isPending || options.isPending ? (
          <Skeleton className="h-64" />
        ) : (
          <SettingsForm settings={settings.data} demoMode={!!options.data?.demoMode} />
        )}
        <MessageLog />
      </div>
    </RequirePermission>
  );
}
