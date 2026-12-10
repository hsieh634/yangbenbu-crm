'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LineBindingInfo } from '@yangbenbu/shared';
import { MessageCircle } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { Textarea } from '@/components/ui/form';
import { FieldError } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { formatDateTime } from '@/lib/utils';

type Delivery = 'queued' | 'not_bound' | 'duplicate';

/** 病患的 LINE 綁定狀態、傳送關懷訊息、解除綁定 */
export function LineCard({ patientId }: { patientId: string }) {
  const can = useCan();
  const toast = useToast();
  const qc = useQueryClient();
  const [composing, setComposing] = useState(false);
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [text, setText] = useState('');
  const [textError, setTextError] = useState<string>();

  const { data, isPending } = useQuery({
    queryKey: ['patient-line', patientId],
    queryFn: () => api<LineBindingInfo>(`/patients/${patientId}/line`),
  });
  const send = useMutation({
    mutationFn: () =>
      api<{ delivery: Delivery }>(`/patients/${patientId}/line/messages`, {
        method: 'POST',
        json: { text },
      }),
    onSuccess: (r) => {
      toast(r.delivery === 'queued' ? '已排入 LINE 傳送' : '病患目前收不到 LINE 訊息');
      setComposing(false);
      setText('');
    },
    onError: (err) => {
      if (err instanceof ApiError && err.problem?.errors)
        setTextError(err.problem.errors[0]?.message);
    },
  });
  const unbind = useMutation({
    mutationFn: () => api(`/patients/${patientId}/line/unbind`, { method: 'POST' }),
    onSuccess: () => {
      toast('已解除 LINE 綁定');
      setConfirmUnbind(false);
      void qc.invalidateQueries({ queryKey: ['patient-line', patientId] });
    },
  });

  return (
    <Card>
      <CardHeader className="flex items-center justify-between gap-2">
        <CardTitle>LINE</CardTitle>
        {data &&
          (data.bound ? (
            data.blocked ? (
              <Badge tone="ochre">已封鎖官方帳號</Badge>
            ) : (
              <Badge tone="jade">已綁定</Badge>
            )
          ) : (
            <Badge>未綁定</Badge>
          ))}
      </CardHeader>
      <CardContent>
        {isPending ? (
          <Skeleton className="h-10" />
        ) : !data?.bound ? (
          <p className="text-sm text-ink-muted">
            病患在診所 LINE 官方帳號開啟「我的養本簿」，以手機與生日綁定後，即可收到提醒與問卷。
          </p>
        ) : (
          <div className="space-y-3 text-sm">
            <p>
              {data.displayName ?? 'LINE 使用者'}
              {data.boundAt && (
                <span className="text-ink-muted">・{formatDateTime(data.boundAt)} 綁定</span>
              )}
            </p>
            {data.blocked && <p className="text-ochre-700">病患已封鎖官方帳號，暫時收不到訊息。</p>}
            <div className="flex flex-wrap gap-2">
              {can('follow_up:write') && !data.blocked && (
                <Button variant="secondary" size="sm" onClick={() => setComposing(true)}>
                  <MessageCircle /> 傳送關懷訊息
                </Button>
              )}
              {can('patient:write') && (
                <Button variant="ghost" size="sm" onClick={() => setConfirmUnbind(true)}>
                  解除綁定
                </Button>
              )}
            </div>
          </div>
        )}
      </CardContent>

      <Dialog
        open={composing}
        onClose={() => setComposing(false)}
        title="傳送 LINE 關懷訊息"
        description="訊息會以診所 LINE 官方帳號傳送給病患。請勿包含診斷、檢查數值等敏感內容。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setComposing(false)}>
              取消
            </Button>
            <Button disabled={send.isPending || !text.trim()} onClick={() => send.mutate()}>
              傳送
            </Button>
          </>
        }
      >
        <Textarea
          aria-label="訊息內容"
          rows={4}
          maxLength={500}
          placeholder="例如：最近睡得還好嗎？有任何不舒服都可以回覆我們。"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setTextError(undefined);
          }}
        />
        <FieldError>{textError}</FieldError>
        {send.error && !textError && <Alert className="mt-3">{send.error.message}</Alert>}
      </Dialog>

      <Dialog
        open={confirmUnbind}
        onClose={() => setConfirmUnbind(false)}
        title="解除 LINE 綁定"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmUnbind(false)}>
              取消
            </Button>
            <Button variant="danger" disabled={unbind.isPending} onClick={() => unbind.mutate()}>
              解除綁定
            </Button>
          </>
        }
      >
        <p className="text-sm">
          解除後該 LINE
          帳號立即登出、看不到病患資料，也不會再收到通知。適用於病患換手機、或綁錯帳號。
        </p>
      </Dialog>
    </Card>
  );
}
