import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface MeterRow {
  key: string;
  label: string;
  /** 0–100 */
  value: number;
  /** 上一次的分數，以細線標示（比較前後變化） */
  previous?: number | null;
  /** 顯示在數值旁的文字，例如「是」「傾向是」「良好」 */
  note?: ReactNode;
  emphasis?: boolean;
}

/**
 * 分數清單：每列一個名稱、一條對齊的長條、一個數字。
 * 同一條基線上的長條比雷達圖更容易比較大小；門檻以細線標示，前次分數以短刻度標示。
 */
export function MeterList({
  rows,
  thresholds = [],
  className,
}: {
  rows: MeterRow[];
  thresholds?: { value: number; label: string }[];
  className?: string;
}) {
  return (
    <div className={cn('space-y-1', className)}>
      {thresholds.length > 0 && (
        <div className="grid grid-cols-[5.5rem_1fr_5.5rem] gap-3 text-[11px] text-ink-muted">
          <span />
          <div className="relative h-4">
            {thresholds.map((t) => (
              <span
                key={t.value}
                className="absolute -translate-x-1/2"
                style={{ left: `${t.value}%` }}
              >
                {t.label}
              </span>
            ))}
          </div>
          <span />
        </div>
      )}
      {rows.map((r) => (
        <div
          key={r.key}
          className="grid grid-cols-[5.5rem_1fr_5.5rem] items-center gap-3 text-sm"
          aria-label={`${r.label} ${r.value} 分${r.previous != null ? `，前次 ${r.previous} 分` : ''}`}
        >
          <span className={cn('truncate', r.emphasis ? 'font-medium' : 'text-ink-muted')}>
            {r.label}
          </span>
          <div className="relative h-2.5 rounded-full bg-jade-50">
            <div
              className="h-full rounded-full"
              style={{
                width: `${Math.max(0, Math.min(100, r.value))}%`,
                background: r.emphasis ? 'var(--color-series-1)' : 'var(--color-jade-200)',
              }}
            />
            {thresholds.map((t) => (
              <span
                key={t.value}
                className="absolute inset-y-[-3px] w-px bg-ink-muted/40"
                style={{ left: `${t.value}%` }}
              />
            ))}
            {r.previous != null && (
              <span
                className="absolute inset-y-[-4px] w-0.5 rounded bg-ink"
                style={{ left: `calc(${Math.max(0, Math.min(100, r.previous))}% - 1px)` }}
                title={`前次 ${r.previous}`}
              />
            )}
          </div>
          <span className="flex items-baseline justify-end gap-1.5 tabular-nums">
            <span className={cn(r.emphasis && 'font-semibold')}>{Math.round(r.value)}</span>
            {r.note && <span className="text-xs text-ink-muted">{r.note}</span>}
          </span>
        </div>
      ))}
    </div>
  );
}
