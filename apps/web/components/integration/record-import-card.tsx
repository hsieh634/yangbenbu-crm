'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  IMPORT_LIMITS,
  RECORD_IMPORT_KIND_LABELS,
  type RecordImportKind,
  type RecordImportPreview,
  type RecordImportResult,
  type RecordImportRowAction,
  addDays,
  localDate,
} from '@yangbenbu/shared';
import { Download, FileUp } from 'lucide-react';
import { useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { Select } from '@/components/ui/form';
import { Label } from '@/components/ui/input';
import { Table, Td, Th } from '@/components/ui/table';
import { useToast } from '@/components/ui/toast';
import { api } from '@/lib/api';
import { downloadCsv, readCsv } from '@/lib/csv';

const ACTION_LABEL: Record<RecordImportRowAction, string> = {
  create: '新增',
  skip: '略過',
  error: '錯誤',
};
const ACTION_TONE = { create: 'jade', skip: 'neutral', error: 'danger' } as const;

const HELP: Record<RecordImportKind, string> = {
  appointments:
    '匯入 HIS 已排定的預約。以病歷號對應病患、以姓名對應醫師；只匯入尚未到來的預約，同病患同醫師同時間已有預約的會略過。日期可為民國或西元。',
  medications:
    '匯入 HIS 的領藥紀錄，系統依天數計算下次可領藥日。同一處方號，或同日同藥名同天數已有紀錄的會略過，重複匯入同一份檔案不會重複建立。',
};

const roc = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return `${Number(y) - 1911}/${m}/${d}`;
};

/** 範例檔：日期以今天為準產生，下載後直接上傳就能看到完整流程 */
function sampleRows(kind: RecordImportKind): string[][] {
  const today = localDate(new Date(), 'Asia/Taipei');
  if (kind === 'appointments') {
    return [
      ['病歷號', '看診日期', '看診時間', '醫師', '診療項目', '備註'],
      ['P00001', roc(addDays(today, 1)), '09:30', '陳柏翰', '針灸', 'HIS 預約'],
      ['P00002', roc(addDays(today, 1)), '10:00', '許心怡醫師', '推拿', ''],
      ['P00003', roc(addDays(today, 2)), '下午2:30', '陳柏翰', '看診', ''],
      ['P00004', roc(addDays(today, 3)), '1500', '許心怡', '', '初診'],
      ['P00005', roc(addDays(today, -1)), '09:00', '陳柏翰', '針灸', '已過期，會被拒絕'],
      ['P99999', roc(addDays(today, 2)), '11:00', '陳柏翰', '', '查無病歷號，會被拒絕'],
    ];
  }
  const tag = today.replaceAll('-', '');
  return [
    ['病歷號', '調劑日期', '給藥天數', '處方名稱', '處方箋號'],
    ['P00001', roc(addDays(today, -2)), '7', '科學中藥 7 日份', `RX${tag}01`],
    ['P00002', roc(addDays(today, -5)), '14', '科學中藥 14 日份', `RX${tag}02`],
    ['P00003', roc(addDays(today, -10)), '7', '', `RX${tag}03`],
    ['P00004', roc(addDays(today, -1)), '28', '水煎藥', `RX${tag}04`],
    ['P00004', roc(addDays(today, -1)), '28', '水煎藥', `RX${tag}04`],
    ['P00005', roc(addDays(today, 3)), '7', '', ''],
  ];
}

export function RecordImportCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<RecordImportKind>('appointments');
  const [file, setFile] = useState<File | null>(null);
  const [encoding, setEncoding] = useState<'auto' | 'utf-8' | 'big5'>('auto');
  const [csv, setCsv] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<RecordImportRowAction | 'all'>('all');
  const [result, setResult] = useState<RecordImportResult | null>(null);
  const label = RECORD_IMPORT_KIND_LABELS[kind];

  const preview = useMutation({
    mutationFn: (v: { kind: RecordImportKind; text: string }) =>
      api<RecordImportPreview>(`/imports/${v.kind}/preview`, {
        method: 'POST',
        json: { csv: v.text },
      }),
  });
  const run = useMutation({
    mutationFn: () =>
      api<RecordImportResult>(`/imports/${kind}`, { method: 'POST', json: { csv } }),
    onSuccess: (r) => {
      setResult(r);
      reset();
      toast(`已匯入 ${r.created} 筆${label}`);
      void qc.invalidateQueries({
        queryKey: kind === 'appointments' ? ['appointments'] : ['dispenses'],
      });
    },
  });

  const reset = () => {
    preview.reset();
    setCsv(null);
    setFile(null);
    setFilter('all');
    if (inputRef.current) inputRef.current.value = '';
  };

  const load = async (f: File | null, enc = encoding, k = kind) => {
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
    preview.mutate({ kind: k, text });
  };

  const p = preview.data;
  const rows = p?.rows.filter((r) => filter === 'all' || r.action === filter) ?? [];
  const ready = p && p.missingColumns.length === 0 && !p.tooManyRows;

  return (
    <Card>
      <CardHeader>
        <CardTitle>匯入 HIS 預約與領藥紀錄</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="匯入類型">
          {(['appointments', 'medications'] as const).map((k) => (
            <button
              key={k}
              role="tab"
              aria-selected={kind === k}
              onClick={() => {
                setKind(k);
                setResult(null);
                if (file) void load(file, encoding, k);
              }}
              className={
                kind === k
                  ? 'rounded-full bg-jade-700 px-3 py-1.5 text-sm text-white'
                  : 'rounded-full border border-line bg-surface px-3 py-1.5 text-sm text-ink-muted hover:text-ink'
              }
            >
              {RECORD_IMPORT_KIND_LABELS[k]}
            </button>
          ))}
        </div>
        <p className="text-ink-muted">
          {HELP[kind]}病患需先建檔（可先用上方的病患名單匯入）。
          <button
            type="button"
            onClick={() => downloadCsv(`his-${kind}-sample.csv`, sampleRows(kind))}
            className="ml-1 inline-flex items-center gap-1 text-jade-700 hover:underline"
          >
            <Download className="size-3.5" />
            下載{label}範例檔
          </button>
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <Label htmlFor="recordCsvFile">CSV 檔案</Label>
            <input
              ref={inputRef}
              id="recordCsvFile"
              type="file"
              accept=".csv,text/csv"
              className="block text-sm file:mr-3 file:rounded-lg file:border file:border-line file:bg-surface file:px-3 file:py-1.5 file:text-sm hover:file:bg-jade-50"
              onChange={(e) => void load(e.target.files?.[0] ?? null)}
            />
          </div>
          <div>
            <Label htmlFor="recordEncoding">編碼</Label>
            <Select
              id="recordEncoding"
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
        </div>
        {readError && <Alert>{readError}</Alert>}
        {preview.error && <Alert>{preview.error.message}</Alert>}
        {result && (
          <Alert className="bg-jade-50 text-jade-700">
            匯入完成：新增 {result.created} 筆{label}、略過 {result.skipped} 筆
            {result.failed > 0 && `、${result.failed} 列有錯誤未匯入`}。
          </Alert>
        )}
        {preview.isPending && <Skeleton className="h-24" />}
        {p && p.missingColumns.length > 0 && (
          <Alert>
            找不到必要欄位：{p.missingColumns.map((c) => c.label).join('、')}。
            請確認第一列是欄位名稱。檔案的欄位：{p.headers.join('、')}
          </Alert>
        )}
        {p && p.tooManyRows && <Alert>每次最多匯入 {p.maxRows} 筆，請分批匯入。</Alert>}
        {ready && (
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
              {(['all', 'create', 'skip', 'error'] as const).map((a) => (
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
      {ready && (
        <>
          <div className="max-h-[28rem] overflow-y-auto border-y border-line">
            <Table>
              <thead className="sticky top-0 bg-surface">
                <tr>
                  <Th>列</Th>
                  <Th>病患</Th>
                  <Th>內容</Th>
                  <Th>處理</Th>
                  <Th className="w-2/5">說明</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.line}>
                    <Td className="text-ink-muted tabular-nums">{r.line}</Td>
                    <Td className="whitespace-nowrap">
                      {r.patientName ?? '—'}
                      <span className="ml-1.5 font-mono text-xs text-ink-muted">
                        {r.chartNo ?? ''}
                      </span>
                    </Td>
                    <Td className="whitespace-nowrap">{r.summary || '—'}</Td>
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
            <Button disabled={p.totals.create === 0 || run.isPending} onClick={() => run.mutate()}>
              <FileUp /> 確認匯入 {p.totals.create} 筆{label}
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}
