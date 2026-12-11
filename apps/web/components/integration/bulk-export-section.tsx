'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BULK_EXPORT_STATUS_LABELS,
  BULK_EXPORT_TTL_HOURS,
  type BulkExportJobItem,
  type BulkExportStatus,
} from '@yangbenbu/shared';
import { FileDown, Layers } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/feedback';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';
import { formatDateTime } from '@/lib/utils';

const KEY = ['bulk-exports'] as const;
const TONE: Record<BulkExportStatus, 'jade' | 'ochre' | 'danger' | 'neutral'> = {
  QUEUED: 'ochre',
  RUNNING: 'ochre',
  COMPLETED: 'jade',
  FAILED: 'danger',
  CANCELLED: 'neutral',
};

/** FHIR 錯誤是 OperationOutcome：取 diagnostics 當訊息 */
function fhirError(err: Error | null): string | null {
  if (!err) return null;
  const issue = (err instanceof ApiError ? err.problem : null) as unknown as {
    issue?: { diagnostics?: string }[];
  } | null;
  return issue?.issue?.[0]?.diagnostics ?? err.message;
}

/** 資料介接頁：FHIR Bulk Data 非同步匯出（大型診所、資料平台定期同步） */
export function BulkExportSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const jobs = useQuery({
    queryKey: KEY,
    queryFn: () => api<BulkExportJobItem[]>('/integration/bulk-exports'),
    refetchInterval: (q) =>
      q.state.data?.some((j) => j.status === 'QUEUED' || j.status === 'RUNNING') ? 2000 : false,
  });
  const start = useMutation({
    mutationFn: () => api<unknown>('/fhir/$export', { headers: { prefer: 'respond-async' } }),
    onSuccess: () => {
      toast('已開始產生匯出檔');
      void qc.invalidateQueries({ queryKey: KEY });
    },
  });

  return (
    <div className="space-y-3 border-t border-line pt-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 font-medium">
            <Layers className="size-4 text-jade-700" aria-hidden />
            非同步匯出（FHIR Bulk Data）
          </p>
          <p className="mt-0.5 text-xs text-ink-muted">
            病患數量多時使用：在背景產生，每種資源一個 NDJSON 檔，保留 {BULK_EXPORT_TTL_HOURS}{' '}
            小時。資料平台可用 API 金鑰呼叫 <code>GET /$export</code>（需加{' '}
            <code>Prefer: respond-async</code>）。
          </p>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => start.mutate()}
          disabled={start.isPending}
        >
          <FileDown /> 開始匯出
        </Button>
      </div>
      {start.error && <Alert>{fhirError(start.error)}</Alert>}
      {jobs.error && <Alert>{jobs.error.message}</Alert>}
      {jobs.data && jobs.data.length > 0 && (
        <ul className="divide-y divide-line rounded-md border border-line text-sm">
          {jobs.data.map((j) => (
            <li key={j.id} className="space-y-1.5 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={TONE[j.status]}>{BULK_EXPORT_STATUS_LABELS[j.status]}</Badge>
                <span className="text-xs text-ink-muted">
                  {formatDateTime(j.createdAt)} 申請 · {formatDateTime(j.expiresAt)} 前可下載
                </span>
              </div>
              {j.error && <p className="text-xs text-danger">{j.error}</p>}
              {j.files.length > 0 && (
                <div className="flex flex-wrap gap-x-3 gap-y-1">
                  {j.files.map((f) => (
                    <a
                      key={f.type}
                      href={f.url}
                      download={`${f.type}.ndjson`}
                      className="whitespace-nowrap text-xs text-jade-700 hover:underline"
                    >
                      {f.type}（{f.count}）
                    </a>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
