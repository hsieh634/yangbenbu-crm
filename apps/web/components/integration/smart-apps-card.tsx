'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  SMART_APP_SCOPES,
  SMART_OFFLINE_LABEL,
  SMART_RESOURCE_LABELS,
  type SmartAppCreated,
  type SmartAppItem,
  type SmartResource,
} from '@yangbenbu/shared';
import { AppWindow, Copy, ExternalLink, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, EmptyState, Skeleton } from '@/components/ui/feedback';
import { Textarea } from '@/components/ui/form';
import { FieldError, Input, Label } from '@/components/ui/input';
import { Table, Td, Th } from '@/components/ui/table';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { formatDateTime } from '@/lib/utils';

/** 內建的示範 App（純前端、公開用戶端），讓試用者走一遍完整的授權流程 */
export const SMART_DEMO_PATH = '/smart-demo';

const resourceOf = (scope: string) =>
  /^patient\/(\w+)\./.exec(scope)?.[1] as SmartResource | undefined;
const scopeLabel = (scope: string) => {
  const r = resourceOf(scope);
  return r ? SMART_RESOURCE_LABELS[r].replace(/（.*）/, '') : '長期存取';
};

function useCopy() {
  const toast = useToast();
  return (value: string, label = '已複製') =>
    void navigator.clipboard.writeText(value).then(() => toast(label));
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const copy = useCopy();
  return (
    <div>
      <p className="text-xs text-ink-muted">{label}</p>
      <div className="mt-1 flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-md bg-paper px-2 py-1.5 text-xs">
          {value}
        </code>
        <Button variant="ghost" size="icon" aria-label={`複製${label}`} onClick={() => copy(value)}>
          <Copy />
        </Button>
      </div>
    </div>
  );
}

function demoLink(app: SmartAppItem, origin: string) {
  return app.redirectUris.includes(`${origin}${SMART_DEMO_PATH}`)
    ? `${SMART_DEMO_PATH}?client_id=${encodeURIComponent(app.clientId)}`
    : null;
}

function CreatedDialog({
  created,
  onClose,
}: {
  created: SmartAppCreated | null;
  onClose: () => void;
}) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const demo = created ? demoLink(created, origin) : null;
  return (
    <Dialog
      open={!!created}
      onClose={onClose}
      title="App 已註冊"
      description={
        created?.clientSecret
          ? '用戶端密鑰只會顯示這一次，請立即複製並交給 App 開發者保存。'
          : '把以下資訊交給 App 開發者。公開用戶端不需要密鑰，以 PKCE 保護授權碼。'
      }
      footer={<Button onClick={onClose}>完成</Button>}
    >
      {created && (
        <div className="space-y-3 text-sm">
          <CopyRow label="client_id" value={created.clientId} />
          {created.clientSecret && <CopyRow label="client_secret" value={created.clientSecret} />}
          <CopyRow label="FHIR Base URL（iss／aud）" value={`${origin}/api/v1/fhir`} />
          <p className="text-xs text-ink-muted">
            App 由 <code>{'{FHIR Base URL}'}/.well-known/smart-configuration</code> 取得授權與 token
            端點。
          </p>
          {demo && (
            <a
              href={demo}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-jade-700 px-3 text-white hover:bg-jade-800"
            >
              <ExternalLink className="size-4" /> 用示範 App 試用授權流程
            </a>
          )}
        </div>
      )}
    </Dialog>
  );
}

export function SmartAppsCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const [name, setName] = useState('');
  const [uris, setUris] = useState('');
  const [confidential, setConfidential] = useState(false);
  const [scopes, setScopes] = useState<string[]>(['patient/Patient.rs', 'patient/Observation.rs']);
  const [created, setCreated] = useState<SmartAppCreated | null>(null);
  const [confirm, setConfirm] = useState<SmartAppItem | null>(null);

  const apps = useQuery({
    queryKey: ['smart-apps'],
    queryFn: () => api<SmartAppItem[]>('/integration/smart-apps'),
  });
  const create = useMutation({
    mutationFn: () =>
      api<SmartAppCreated>('/integration/smart-apps', {
        method: 'POST',
        json: {
          name,
          redirectUris: uris
            .split(/\s+/)
            .map((u) => u.trim())
            .filter(Boolean),
          confidential,
          scopes,
        },
      }),
    onSuccess: (a) => {
      setCreated(a);
      setName('');
      setUris('');
      setConfidential(false);
      void qc.invalidateQueries({ queryKey: ['smart-apps'] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api<void>(`/integration/smart-apps/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast('App 已停用');
      setConfirm(null);
      void qc.invalidateQueries({ queryKey: ['smart-apps'] });
    },
  });
  const fieldError =
    create.error instanceof ApiError ? create.error.problem?.errors?.[0]?.message : undefined;
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  const fillDemo = () => {
    setName('養本簿示範 App');
    setUris(`${origin}${SMART_DEMO_PATH}`);
    setConfidential(false);
    setScopes([...SMART_APP_SCOPES]);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>病患授權 App（SMART on FHIR）</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-ink-muted">
          健康管理、保險或個人健康紀錄 App 註冊後，病患可在 LINE 確認授權，讓 App 讀取
          <strong className="text-ink">病患本人</strong>
          的資料。採國際通用的 SMART App Launch 標準（OAuth 2.0 + PKCE），唯讀，病患隨時可取消。
        </p>
        <form onSubmit={onSubmit} className="space-y-3" noValidate>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="smartName">App 名稱（病患會看到）</Label>
              <Input
                id="smartName"
                value={name}
                maxLength={40}
                placeholder="例如：健康日記"
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="smartUris">導向網址（一行一個）</Label>
              <Textarea
                id="smartUris"
                rows={2}
                className="font-mono text-xs"
                value={uris}
                placeholder="https://app.example.com/callback"
                onChange={(e) => setUris(e.target.value)}
              />
            </div>
          </div>
          <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <legend className="mb-1 text-ink-muted">可申請的資料</legend>
            {SMART_APP_SCOPES.map((scope) => (
              <label key={scope} className="inline-flex min-h-8 items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(e) =>
                    setScopes((cur) =>
                      e.target.checked ? [...cur, scope] : cur.filter((s) => s !== scope),
                    )
                  }
                />
                {scopeLabel(scope)}
              </label>
            ))}
          </fieldset>
          <label className="inline-flex min-h-8 items-center gap-1.5">
            <input
              type="checkbox"
              checked={confidential}
              onChange={(e) => setConfidential(e.target.checked)}
            />
            機密用戶端（App 有自己的伺服器，可以保管密鑰）
          </label>
          <FieldError>{fieldError}</FieldError>
          {create.error && !fieldError && <Alert>{create.error.message}</Alert>}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={create.isPending || !name.trim() || !uris.trim()}>
              <AppWindow /> 註冊 App
            </Button>
            <Button type="button" variant="ghost" onClick={fillDemo}>
              填入內建示範 App
            </Button>
          </div>
          <p className="text-xs text-ink-muted">
            「長期存取」：{SMART_OFFLINE_LABEL.replace(/^長期存取：/, '')}。 App
            拿不到完整身分證字號與醫師欄位，也不能使用 Bulk 匯出。
          </p>
        </form>
      </CardContent>
      {apps.error ? (
        <Alert className="m-4">{apps.error.message}</Alert>
      ) : apps.isPending ? (
        <Skeleton className="m-4 h-24" />
      ) : apps.data.length === 0 ? (
        <EmptyState title="尚未註冊 App">
          可先按「填入內建示範 App」，以示範病患走一遍授權流程。
        </EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>App</Th>
              <Th>client_id</Th>
              <Th className="whitespace-nowrap">授權病患</Th>
              <Th>建立</Th>
              <Th className="w-0" />
            </tr>
          </thead>
          <tbody>
            {apps.data.map((a) => {
              const demo = demoLink(a, origin);
              return (
                <tr key={a.id} className={a.revokedAt ? 'text-ink-muted' : undefined}>
                  <Td className="min-w-40">
                    {a.name} {a.revokedAt && <Badge>已停用</Badge>}
                    {a.confidential && <Badge tone="ochre">機密</Badge>}
                    <span className="mt-0.5 flex flex-wrap gap-1">
                      {a.scopes.map((s) => (
                        <Badge key={s} tone="jade">
                          {scopeLabel(s)}
                        </Badge>
                      ))}
                    </span>
                  </Td>
                  <Td>
                    <code className="text-xs break-all">{a.clientId}</code>
                  </Td>
                  <Td className="tabular-nums">{a.activeGrants} 位</Td>
                  <Td className="whitespace-nowrap text-xs">{formatDateTime(a.createdAt)}</Td>
                  <Td>
                    {!a.revokedAt && (
                      <span className="flex gap-1">
                        {demo && (
                          <a
                            href={demo}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-jade-700 hover:bg-jade-50"
                          >
                            <ExternalLink className="size-4" /> 試用
                          </a>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="whitespace-nowrap"
                          onClick={() => setConfirm(a)}
                        >
                          <Trash2 /> 停用
                        </Button>
                      </span>
                    )}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      <CreatedDialog created={created} onClose={() => setCreated(null)} />
      <Dialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={`停用「${confirm?.name ?? ''}」？`}
        description="停用後所有病患的授權立即失效，App 無法再讀取任何資料。此動作無法復原。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              disabled={revoke.isPending}
              onClick={() => confirm && revoke.mutate(confirm.id)}
            >
              停用 App
            </Button>
          </>
        }
      >
        {revoke.error && <Alert>{revoke.error.message}</Alert>}
      </Dialog>
    </Card>
  );
}
