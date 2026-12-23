'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  API_KEY_RATE_LIMIT_PER_MINUTE,
  API_KEY_SCOPE_LABELS,
  API_KEY_SCOPES,
  type ApiKeyScope,
  DEMO_VISITOR_DATA_TTL_HOURS,
  IMPORT_LIMITS,
  type ApiKeyCreated,
  type ApiKeyItem,
  type ImportRowAction,
  type PatientImportPreview,
  type PatientImportResult,
} from '@yangbenbu/shared';
import { Copy, Download, ExternalLink, FileUp, KeyRound, Trash2 } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { BulkExportSection } from '@/components/integration/bulk-export-section';
import {
  HIS_SYNC_SCRIPT_URL,
  HisSyncCard,
  downloadText,
  hisSyncConfig,
} from '@/components/integration/his-sync-card';
import { RecordImportCard } from '@/components/integration/record-import-card';
import { SmartAppsCard } from '@/components/integration/smart-apps-card';
import { RequirePermission } from '@/components/shell/guards';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, EmptyState, PageHeader, Skeleton } from '@/components/ui/feedback';
import { Select, Textarea } from '@/components/ui/form';
import { FieldError, Input, Label } from '@/components/ui/input';
import { Table, Td, Th } from '@/components/ui/table';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { readCsv } from '@/lib/csv';
import { formatDateTime } from '@/lib/utils';

function useCopy() {
  const toast = useToast();
  return (value: string, label = '已複製') =>
    void navigator.clipboard.writeText(value).then(() => toast(label));
}

// ── FHIR ────────────────────────────────────────────────────────────
function FhirCard() {
  const can = useCan();
  const copy = useCopy();
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const base = `${origin}/api/v1/fhir`;
  return (
    <Card>
      <CardHeader>
        <CardTitle>FHIR API</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-ink-muted">
          依衛福部「臺灣核心實作指引（TW Core
          IG）」的格式輸出病患、就診、健康數據、問卷、領藥與預約。 HIS、健康存摺類 App
          或資料平台可用 API 金鑰讀取；HIS 可用「HIS 回寫」金鑰送回健康數據與就診完成狀態。
        </p>
        <div>
          <p className="text-xs text-ink-muted">FHIR Base URL</p>
          <div className="mt-1 flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md bg-paper px-2 py-1.5 text-xs">
              {base}
            </code>
            <Button
              variant="ghost"
              size="icon"
              aria-label="複製 FHIR Base URL"
              onClick={() => copy(base)}
            >
              <Copy />
            </Button>
          </div>
        </div>
        <ul className="space-y-1 break-all text-xs text-ink-muted">
          <li>
            <code>GET /Patient?identifier=病歷號或身分證字號</code>
          </li>
          <li>
            <code>GET /Observation?patient=病患ID&amp;code=29463-7</code>
          </li>
          <li>
            <code>GET /Patient/病患ID/$everything</code>
          </li>
        </ul>
        <div className="flex flex-wrap gap-2">
          <a
            href="/api/v1/fhir/metadata"
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-3 text-sm hover:bg-jade-50"
          >
            <ExternalLink className="size-4" /> CapabilityStatement
          </a>
          {can('data:export') && (
            <a
              href="/api/v1/integration/export"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-jade-700 px-3 text-sm text-white hover:bg-jade-800"
            >
              <Download className="size-4" /> 下載全診所資料（FHIR Bundle）
            </a>
          )}
        </div>
        <p className="text-xs text-ink-muted">
          全診所匯出用於備份或更換系統，會包含完整身分證字號，並寫入稽核紀錄。
        </p>
        {can('data:export') && <BulkExportSection />}
      </CardContent>
    </Card>
  );
}

// ── API 金鑰 ────────────────────────────────────────────────────────
function CreatedKeyDialog({
  created,
  onClose,
}: {
  created: ApiKeyCreated | null;
  onClose: () => void;
}) {
  const copy = useCopy();
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const canRead = !!created?.scopes.includes('fhir:read');
  const canWrite = !!created?.scopes.includes('fhir:write');
  const canImport = !!created?.scopes.includes('import:write');
  const example = created
    ? `curl -H "Authorization: Bearer ${created.key}" \\\n  ${origin}/api/v1/fhir/Patient?identifier=P00001`
    : '';
  const writeExample = created
    ? `curl -X PUT -H "Authorization: Bearer ${created.key}" \\
  -H "Content-Type: application/fhir+json" \\
  -d '{"resourceType":"Encounter","id":"<就診 ID>","status":"finished"}' \\
  ${origin}/api/v1/fhir/Encounter/<就診 ID>`
    : '';
  return (
    <Dialog
      open={!!created}
      onClose={onClose}
      title="金鑰已建立"
      description="完整金鑰只會顯示這一次，請立即複製並交給介接廠商保存。"
      footer={<Button onClick={onClose}>我已複製，關閉</Button>}
    >
      {created && (
        <div className="space-y-4 text-sm">
          <div>
            <p className="text-xs text-ink-muted">{created.name}</p>
            <div className="mt-1 flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-md bg-paper px-2 py-1.5 text-xs">
                {created.key}
              </code>
              <Button variant="secondary" size="sm" onClick={() => copy(created.key, '已複製金鑰')}>
                <Copy /> 複製
              </Button>
            </div>
          </div>
          {canRead && (
            <div>
              <p className="text-xs text-ink-muted">FHIR 呼叫範例</p>
              <pre className="mt-1 overflow-x-auto rounded-md bg-paper px-2 py-1.5 text-xs">
                {example}
              </pre>
            </div>
          )}
          {canWrite && (
            <div>
              <p className="text-xs text-ink-muted">HIS 回寫範例：批價完成後標記就診完成</p>
              <pre className="mt-1 overflow-x-auto rounded-md bg-paper px-2 py-1.5 text-xs">
                {writeExample}
              </pre>
            </div>
          )}
          {canImport && (
            <div className="rounded-md border border-line p-3">
              <p className="font-medium">HIS 資料夾自動匯入</p>
              <p className="mt-1 text-xs text-ink-muted">
                設定檔已填入網址與金鑰，放在同步程式旁邊，修改 folder 為 HIS 匯出的資料夾即可。
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    downloadText('his-sync.config.json', hisSyncConfig(created.key, origin))
                  }
                >
                  <Download /> 下載設定檔
                </Button>
                <a
                  href={HIS_SYNC_SCRIPT_URL}
                  download="his-sync.mjs"
                  className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-sm text-jade-700 hover:underline"
                >
                  下載同步程式
                </a>
              </div>
            </div>
          )}
          <Alert className="bg-ochre-100 text-ochre-700">
            {canRead && '讀取權限不含完整身分證字號與醫師欄位。'}
            {canWrite && '回寫權限只能新增健康數據、更新就診狀態與 HIS 就診序號，不能讀取資料。'}
            {canImport && '匯入權限只能新增病患、預約與領藥紀錄，不能讀取資料。'}
            外洩時請立即撤銷。
          </Alert>
        </div>
      )}
    </Dialog>
  );
}

/** 「203.0.113.10, 10.0.0.0/8」或一行一筆 → 陣列 */
const splitIps = (text: string) =>
  text
    .split(/[\s,，、]+/)
    .map((v) => v.trim())
    .filter(Boolean);

function AllowedIpsDialog({ apiKey, onClose }: { apiKey: ApiKeyItem | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  // 父層以 key 切換金鑰，開啟時帶入目前的設定
  const [text, setText] = useState(apiKey?.allowedIps.join('\n') ?? '');
  const save = useMutation({
    mutationFn: () =>
      api<{ allowedIps: string[] }>(`/integration/api-keys/${apiKey!.id}`, {
        method: 'PATCH',
        json: { allowedIps: splitIps(text) },
      }),
    onSuccess: (r) => {
      toast(r.allowedIps.length ? '已更新允許的 IP' : '已取消 IP 限制');
      void qc.invalidateQueries({ queryKey: ['api-keys'] });
      onClose();
    },
  });
  const error =
    save.error instanceof ApiError
      ? (save.error.problem?.errors?.[0]?.message ?? save.error.message)
      : save.error?.message;
  return (
    <Dialog
      open={!!apiKey}
      onClose={onClose}
      title={`「${apiKey?.name ?? ''}」允許的來源 IP`}
      description="只有這些 IP 或網段能使用這把金鑰；留空代表不限制。建議填入介接廠商主機的固定 IP。"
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
      <Label htmlFor="allowedIps">一行一筆（IP 或 CIDR 網段）</Label>
      <Textarea
        id="allowedIps"
        rows={4}
        className="font-mono"
        value={text}
        aria-invalid={!!error}
        placeholder={'203.0.113.10\n198.51.100.0/24'}
        onChange={(e) => setText(e.target.value)}
      />
      <FieldError>{error}</FieldError>
    </Dialog>
  );
}

function ApiKeysCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState('');
  const [ips, setIps] = useState('');
  const [scopes, setScopes] = useState<ApiKeyScope[]>(['fhir:read']);
  const [editing, setEditing] = useState<ApiKeyItem | null>(null);
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);
  const [confirm, setConfirm] = useState<ApiKeyItem | null>(null);
  const keys = useQuery({
    queryKey: ['api-keys'],
    queryFn: () => api<ApiKeyItem[]>('/integration/api-keys'),
  });
  const create = useMutation({
    mutationFn: () =>
      api<ApiKeyCreated>('/integration/api-keys', {
        method: 'POST',
        json: { name, allowedIps: splitIps(ips), scopes },
      }),
    onSuccess: (k) => {
      setCreated(k);
      setName('');
      setIps('');
      setScopes(['fhir:read']);
      void qc.invalidateQueries({ queryKey: ['api-keys'] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api<void>(`/integration/api-keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast('金鑰已撤銷');
      setConfirm(null);
      void qc.invalidateQueries({ queryKey: ['api-keys'] });
    },
  });
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  const fieldError =
    create.error instanceof ApiError ? create.error.problem?.errors?.[0]?.message : undefined;

  return (
    <Card>
      <CardHeader>
        <CardTitle>API 金鑰</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-2" noValidate>
          <div className="min-w-48 flex-1">
            <Label htmlFor="keyName">名稱（介接對象）</Label>
            <Input
              id="keyName"
              placeholder="例如：展望 HIS、健康 App"
              value={name}
              maxLength={50}
              aria-invalid={!!fieldError}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="min-w-48 flex-1">
            <Label htmlFor="keyIps">允許的來源 IP（選填）</Label>
            <Input
              id="keyIps"
              className="font-mono"
              placeholder="例如：203.0.113.10, 198.51.100.0/24"
              value={ips}
              onChange={(e) => setIps(e.target.value)}
            />
          </div>
          <fieldset className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <legend className="sr-only">權限</legend>
            <span className="text-ink-muted">權限：</span>
            {API_KEY_SCOPES.map((scope) => (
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
                {API_KEY_SCOPE_LABELS[scope]}
              </label>
            ))}
            <Button
              type="submit"
              className="ml-auto"
              disabled={create.isPending || !name.trim() || scopes.length === 0}
            >
              <KeyRound /> 建立金鑰
            </Button>
          </fieldset>
        </form>
        <FieldError>{fieldError}</FieldError>
        {create.error && !fieldError && <Alert>{create.error.message}</Alert>}
        <p className="text-xs text-ink-muted">
          每把金鑰每分鐘最多呼叫 {API_KEY_RATE_LIMIT_PER_MINUTE} 次。限制來源 IP
          後，金鑰即使外流，從其他地方也無法使用。
        </p>
      </CardContent>
      {keys.error ? (
        <Alert className="m-4">{keys.error.message}</Alert>
      ) : keys.isPending ? (
        <Skeleton className="m-4 h-24" />
      ) : keys.data.length === 0 ? (
        <EmptyState title="尚未建立金鑰">每個介接對象建立一把，方便個別撤銷與追蹤用量。</EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>名稱</Th>
              <Th>金鑰</Th>
              <Th className="whitespace-nowrap">來源 IP</Th>
              <Th>建立</Th>
              <Th>最後使用</Th>
              <Th className="w-0" />
            </tr>
          </thead>
          <tbody>
            {keys.data.map((k) => (
              <tr key={k.id} className={k.revokedAt ? 'text-ink-muted' : undefined}>
                <Td className="whitespace-nowrap">
                  {k.name} {k.revokedAt && <Badge>已撤銷</Badge>}
                  <span className="mt-0.5 flex gap-1">
                    {k.scopes.map((scope) => (
                      <Badge key={scope} tone={scope === 'fhir:read' ? 'jade' : 'ochre'}>
                        {API_KEY_SCOPE_LABELS[scope]}
                      </Badge>
                    ))}
                  </span>
                </Td>
                <Td>
                  <code className="text-xs">{k.prefix}…</code>
                </Td>
                <Td className="min-w-28 text-xs">
                  {k.allowedIps.length ? (
                    <span className="block font-mono">
                      {k.allowedIps.map((ip) => (
                        <span key={ip} className="block whitespace-nowrap">
                          {ip}
                        </span>
                      ))}
                    </span>
                  ) : (
                    <span className="whitespace-nowrap text-ink-muted">不限制</span>
                  )}
                  {!k.revokedAt && (
                    <button
                      type="button"
                      onClick={() => setEditing(k)}
                      className="whitespace-nowrap text-jade-700 hover:underline [&:not(:first-child)]:ml-2"
                    >
                      修改
                    </button>
                  )}
                </Td>
                <Td className="whitespace-nowrap text-xs">
                  {formatDateTime(k.createdAt)}
                  <span className="block text-ink-muted">{k.createdBy}</span>
                </Td>
                <Td className="whitespace-nowrap text-xs">
                  {k.lastUsedAt ? formatDateTime(k.lastUsedAt) : '—'}
                </Td>
                <Td>
                  {!k.revokedAt && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="whitespace-nowrap"
                      onClick={() => setConfirm(k)}
                    >
                      <Trash2 /> 撤銷
                    </Button>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <CreatedKeyDialog created={created} onClose={() => setCreated(null)} />
      <AllowedIpsDialog
        key={editing?.id ?? 'none'}
        apiKey={editing}
        onClose={() => setEditing(null)}
      />
      <Dialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={`撤銷「${confirm?.name ?? ''}」？`}
        description="撤銷後立即失效，使用這把金鑰的系統將無法再讀取或寫入資料。此動作無法復原。"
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
              撤銷金鑰
            </Button>
          </>
        }
      >
        {revoke.error && <Alert>{revoke.error.message}</Alert>}
      </Dialog>
    </Card>
  );
}

// ── HIS 匯入 ────────────────────────────────────────────────────────
const ACTION_LABEL: Record<ImportRowAction, string> = {
  create: '新增',
  update: '更新',
  skip: '略過',
  error: '錯誤',
};
const ACTION_TONE = { create: 'jade', update: 'ochre', skip: 'neutral', error: 'danger' } as const;

function ImportCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [encoding, setEncoding] = useState<'auto' | 'utf-8' | 'big5'>('auto');
  const [updateExisting, setUpdateExisting] = useState(false);
  const [csv, setCsv] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ImportRowAction | 'all'>('all');
  const [result, setResult] = useState<PatientImportResult | null>(null);

  const preview = useMutation({
    mutationFn: (v: { text: string; update: boolean }) =>
      api<PatientImportPreview>('/imports/patients/preview', {
        method: 'POST',
        json: { csv: v.text, updateExisting: v.update },
      }),
  });
  const run = useMutation({
    mutationFn: () =>
      api<PatientImportResult>('/imports/patients', {
        method: 'POST',
        json: { csv, updateExisting },
      }),
    onSuccess: (r) => {
      setResult(r);
      preview.reset();
      setCsv(null);
      setFile(null);
      if (inputRef.current) inputRef.current.value = '';
      toast(`已匯入：新增 ${r.created} 位、更新 ${r.updated} 位`);
      void qc.invalidateQueries({ queryKey: ['patients'] });
    },
  });

  const load = async (f: File | null, enc = encoding) => {
    setFile(f);
    setResult(null);
    setReadError(null);
    preview.reset();
    setCsv(null);
    if (!f) return;
    if (f.size > IMPORT_LIMITS.maxChars * 3) {
      setReadError('檔案太大，請分批匯入（每次最多 2000 筆）');
      return;
    }
    const text = await readCsv(f, enc);
    setCsv(text);
    preview.mutate({ text, update: updateExisting });
  };

  const p = preview.data;
  const rows = p?.rows.filter((r) => filter === 'all' || r.action === filter) ?? [];
  const willWrite = p ? p.totals.create + p.totals.update : 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>匯入 HIS 病患名單</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="text-ink-muted">
          從 HIS
          匯出病患名單（CSV），先預覽比對結果再確認匯入。以病歷號或身分證字號比對既有病患，不會重複建檔；
          生日可為民國或西元格式。
          <a
            href="/samples/his-patients-sample.csv"
            download
            className="ml-1 text-jade-700 hover:underline"
          >
            下載範例檔
          </a>
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <Label htmlFor="csvFile">CSV 檔案</Label>
            <input
              ref={inputRef}
              id="csvFile"
              type="file"
              accept=".csv,text/csv"
              className="block text-sm file:mr-3 file:rounded-lg file:border file:border-line file:bg-surface file:px-3 file:py-1.5 file:text-sm hover:file:bg-jade-50"
              onChange={(e) => void load(e.target.files?.[0] ?? null)}
            />
          </div>
          <div>
            <Label htmlFor="encoding">編碼</Label>
            <Select
              id="encoding"
              value={encoding}
              onChange={(e) => {
                const enc = e.target.value as typeof encoding;
                setEncoding(enc);
                if (file) void load(file, enc);
              }}
            >
              <option value="auto">自動判斷</option>
              <option value="utf-8">UTF-8</option>
              <option value="big5">Big5（Excel 預設）</option>
            </Select>
          </div>
          <label className="inline-flex h-10 items-center gap-2">
            <input
              type="checkbox"
              checked={updateExisting}
              onChange={(e) => {
                setUpdateExisting(e.target.checked);
                if (csv) preview.mutate({ text: csv, update: e.target.checked });
              }}
            />
            已建檔的病患更新電話、地址等聯絡資料
          </label>
        </div>
        {readError && <Alert>{readError}</Alert>}
        {preview.error && <Alert>{preview.error.message}</Alert>}
        {result && (
          <Alert className="bg-jade-50 text-jade-700">
            匯入完成：新增 {result.created} 位、更新 {result.updated} 位、略過 {result.skipped} 位
            {result.failed > 0 && `、${result.failed} 列有錯誤未匯入`}。
          </Alert>
        )}
        {preview.isPending && <Skeleton className="h-24" />}
        {p && p.missingColumns.length > 0 && (
          <Alert>
            找不到必要欄位：{p.missingColumns.map((c) => c.label).join('、')}。
            請確認第一列是欄位名稱（例如「姓名、出生日期、手機」）。檔案的欄位：
            {p.headers.join('、')}
          </Alert>
        )}
        {p && p.tooManyRows && <Alert>每次最多匯入 {p.maxRows} 筆，請分批匯入。</Alert>}
        {p && p.missingColumns.length === 0 && !p.tooManyRows && (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1.5 text-xs">
              {p.columns
                .filter((c) => c.header)
                .map((c) => (
                  <span key={c.column} className="rounded-md bg-paper px-2 py-1">
                    {c.header} → <span className="font-medium">{c.label}</span>
                  </span>
                ))}
              {p.unmapped.length > 0 && (
                <span className="px-2 py-1 text-ink-muted">不匯入：{p.unmapped.join('、')}</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="篩選">
              {(['all', 'create', 'update', 'skip', 'error'] as const).map((a) => (
                <Button
                  key={a}
                  size="sm"
                  variant={filter === a ? 'primary' : 'secondary'}
                  onClick={() => setFilter(a)}
                  aria-pressed={filter === a}
                >
                  {a === 'all' ? `全部 ${p.rows.length}` : `${ACTION_LABEL[a]} ${p.totals[a]}`}
                </Button>
              ))}
            </div>
          </div>
        )}
      </CardContent>
      {p && p.missingColumns.length === 0 && !p.tooManyRows && (
        <>
          <div className="max-h-[28rem] overflow-y-auto border-y border-line">
            <Table>
              <thead className="sticky top-0 bg-surface">
                <tr>
                  <Th>列</Th>
                  <Th>病歷號</Th>
                  <Th>姓名</Th>
                  <Th>處理</Th>
                  <Th className="w-1/2">說明</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.line}>
                    <Td className="text-ink-muted tabular-nums">{r.line}</Td>
                    <Td className="whitespace-nowrap">{r.matchedChartNo ?? r.chartNo ?? '—'}</Td>
                    <Td className="whitespace-nowrap">{r.name || '—'}</Td>
                    <Td>
                      <Badge tone={ACTION_TONE[r.action]}>{ACTION_LABEL[r.action]}</Badge>
                    </Td>
                    <Td className={r.action === 'error' ? 'text-danger' : 'text-ink-muted'}>
                      {r.messages.join('；') || '—'}
                    </Td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <Td colSpan={5} className="py-6 text-center text-ink-muted">
                      沒有符合的列
                    </Td>
                  </tr>
                )}
              </tbody>
            </Table>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-3 px-6 py-4">
            {run.error && <p className="text-sm text-danger">{run.error.message}</p>}
            {p.totals.error > 0 && (
              <p className="text-sm text-ink-muted">
                有錯誤的 {p.totals.error} 列不會匯入，可修正後再匯入一次。
              </p>
            )}
            <Button disabled={willWrite === 0 || run.isPending} onClick={() => run.mutate()}>
              <FileUp /> 確認匯入（新增 {p.totals.create}、更新 {p.totals.update}）
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

export default function IntegrationPage() {
  const can = useCan();
  const options = useQuery({
    queryKey: ['auth', 'options'],
    queryFn: () => api<{ demoMode: boolean }>('/auth/options'),
    staleTime: Infinity,
  });
  return (
    <RequirePermission permission="integration:manage">
      <PageHeader
        title="資料介接"
        description="與 HIS、健康 App 或資料平台交換資料：FHIR 標準格式輸出、API 金鑰、病患授權 App（SMART on FHIR）、HIS 病患名單、預約與領藥紀錄匯入（手動上傳或診所電腦自動同步）。"
      />
      <div className="space-y-6">
        {options.data?.demoMode && (
          <Alert className="bg-ochre-100 text-ochre-700">
            示範站：所有試用者共用資料。您建立的 API 金鑰、註冊的 App 與匯入的資料保留{' '}
            {DEMO_VISITOR_DATA_TTL_HOURS} 小時後自動清除，每次最多匯入 {IMPORT_LIMITS.demoMaxRows}{' '}
            筆。
          </Alert>
        )}
        <div className="grid gap-6 xl:grid-cols-2 [&>*]:min-w-0">
          <FhirCard />
          <ApiKeysCard />
        </div>
        <SmartAppsCard />
        {can('data:import') && <ImportCard />}
        {can('data:import') && <RecordImportCard />}
        {can('data:import') && <HisSyncCard />}
      </div>
    </RequirePermission>
  );
}
