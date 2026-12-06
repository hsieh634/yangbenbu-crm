'use client';

import { Table2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { useWidth } from './use-width';

export interface LineSeries {
  label: string;
  /** CSS 顏色（使用 --color-series-*） */
  color: string;
  points: { x: number; y: number }[];
}

const PAD = { top: 16, right: 56, bottom: 28, left: 44 };

/** 整齊的刻度，且一定涵蓋 [min, max]（資料不會畫到格線外） */
function niceTicks(min: number, max: number, count = 4): number[] {
  if (min === max) return [min - 1, min, min + 1];
  const span = max - min;
  const step = 10 ** Math.floor(Math.log10(span / count));
  const nice = [1, 2, 2.5, 5, 10].map((m) => m * step).find((s) => span / s <= count) ?? step * 10;
  const start = Math.floor(min / nice) * nice;
  const ticks: number[] = [];
  for (let v = start; ; v += nice) {
    ticks.push(Math.round(v * 1000) / 1000);
    if (v >= max - nice * 0.001) break;
  }
  return ticks;
}

/**
 * 折線圖：2px 線、8px 端點（2px 底色外框）、單一 y 軸、細格線。
 * 滑鼠／觸控顯示十字線與該時間點的數值；可切換為表格檢視。
 * 兩條以上的線一定有圖例，且在線尾標示最後的數值。
 */
export function LineChart({
  series,
  unit,
  formatX,
  height = 220,
  className,
}: {
  series: LineSeries[];
  unit?: string;
  formatX: (x: number) => string;
  height?: number;
  className?: string;
}) {
  const { ref, width } = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);

  const all = series.flatMap((s) => s.points);
  const { xMin, xMax, yTicks } = useMemo(() => {
    const xs = all.map((p) => p.x);
    const ys = all.map((p) => p.y);
    const lo = Math.min(...ys);
    const hi = Math.max(...ys);
    const pad = (hi - lo || Math.abs(hi) || 1) * 0.15;
    // 數值都不為負（人次、體重）時，下界不低於 0
    const floor = lo >= 0 ? Math.max(0, lo - pad) : lo - pad;
    return { xMin: Math.min(...xs), xMax: Math.max(...xs), yTicks: niceTicks(floor, hi + pad) };
  }, [all]);

  if (!all.length) return <p className="py-8 text-center text-sm text-ink-muted">尚無資料</p>;

  const yMin = yTicks[0]!;
  const yMax = yTicks[yTicks.length - 1]!;
  const w = width - PAD.left - PAD.right;
  const h = height - PAD.top - PAD.bottom;
  const sx = (x: number) => PAD.left + (xMax === xMin ? w / 2 : ((x - xMin) / (xMax - xMin)) * w);
  const sy = (y: number) => PAD.top + h - ((y - yMin) / (yMax - yMin || 1)) * h;
  const xs = [...new Set(all.map((p) => p.x))].sort((a, b) => a - b);
  const xLabels =
    xs.length <= 2 ? xs : [xs[0]!, xs[Math.floor(xs.length / 2)]!, xs[xs.length - 1]!];

  const onMove = (clientX: number, rect: DOMRect) => {
    const px = clientX - rect.left;
    let best = xs[0]!;
    for (const x of xs) if (Math.abs(sx(x) - px) < Math.abs(sx(best) - px)) best = x;
    setHover(best);
  };
  const fmt = (v: number) => `${Number.isInteger(v) ? v : v.toFixed(1)}`;

  return (
    <div className={cn('relative min-w-0', className)}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        {series.length > 1 ? (
          <ul className="flex flex-wrap gap-4 text-xs text-ink-muted" aria-label="圖例">
            {series.map((s) => (
              <li key={s.label} className="inline-flex items-center gap-1.5">
                <span className="h-0.5 w-4 rounded" style={{ background: s.color }} />
                {s.label}
              </li>
            ))}
          </ul>
        ) : (
          <span />
        )}
        <button
          type="button"
          onClick={() => setTable(!table)}
          className="inline-flex items-center gap-1 text-xs text-ink-muted hover:text-ink"
          aria-pressed={table}
        >
          <Table2 className="size-3.5" /> {table ? '圖表' : '表格'}
        </button>
      </div>

      {table ? (
        <div className="max-h-64 overflow-y-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-ink-muted">
                <th className="py-1 font-normal">日期</th>
                {series.map((s) => (
                  <th key={s.label} className="py-1 text-right font-normal">
                    {s.label}
                    {unit && `（${unit}）`}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {[...xs].reverse().map((x) => (
                <tr key={x} className="border-t border-line">
                  <td className="py-1">{formatX(x)}</td>
                  {series.map((s) => {
                    const p = s.points.find((q) => q.x === x);
                    return (
                      <td key={s.label} className="py-1 text-right">
                        {p ? fmt(p.y) : '—'}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div ref={ref} className="relative w-full min-w-0 overflow-hidden">
          <svg
            width={width}
            height={height}
            role="img"
            aria-label={`${series.map((s) => s.label).join('、')}趨勢圖`}
            onMouseMove={(e) => onMove(e.clientX, e.currentTarget.getBoundingClientRect())}
            onTouchMove={(e) =>
              e.touches[0] && onMove(e.touches[0].clientX, e.currentTarget.getBoundingClientRect())
            }
            onMouseLeave={() => setHover(null)}
            className="block touch-pan-y"
          >
            {yTicks.map((t) => (
              <g key={t}>
                <line
                  x1={PAD.left}
                  x2={PAD.left + w}
                  y1={sy(t)}
                  y2={sy(t)}
                  stroke="var(--color-grid)"
                  strokeWidth={1}
                />
                <text
                  x={PAD.left - 8}
                  y={sy(t)}
                  dy="0.32em"
                  textAnchor="end"
                  className="fill-ink-muted text-[11px] tabular-nums"
                >
                  {fmt(t)}
                </text>
              </g>
            ))}
            {xLabels.map((x, i) => (
              <text
                key={x}
                x={sx(x)}
                y={height - 8}
                textAnchor={
                  xLabels.length > 1 && i === 0
                    ? 'start'
                    : i === xLabels.length - 1 && xLabels.length > 1
                      ? 'end'
                      : 'middle'
                }
                className="fill-ink-muted text-[11px]"
              >
                {formatX(x)}
              </text>
            ))}
            {hover !== null && (
              <line
                x1={sx(hover)}
                x2={sx(hover)}
                y1={PAD.top}
                y2={PAD.top + h}
                stroke="var(--color-ink-muted)"
                strokeWidth={1}
                strokeOpacity={0.4}
              />
            )}
            {series.map((s) => {
              const pts = [...s.points].sort((a, b) => a.x - b.x);
              const last = pts[pts.length - 1];
              const d = pts.map((p, i) => `${i ? 'L' : 'M'}${sx(p.x)},${sy(p.y)}`).join('');
              const hp = hover !== null ? pts.find((p) => p.x === hover) : undefined;
              return (
                <g key={s.label}>
                  <path
                    d={d}
                    fill="none"
                    stroke={s.color}
                    strokeWidth={2}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                  {last && (
                    <>
                      <circle
                        cx={sx(last.x)}
                        cy={sy(last.y)}
                        r={4}
                        fill={s.color}
                        stroke="var(--color-surface)"
                        strokeWidth={2}
                      />
                      <text
                        x={sx(last.x) + 8}
                        y={sy(last.y)}
                        dy="0.32em"
                        className="fill-ink text-[11px] font-medium tabular-nums"
                      >
                        {fmt(last.y)}
                      </text>
                    </>
                  )}
                  {hp && (
                    <circle
                      cx={sx(hp.x)}
                      cy={sy(hp.y)}
                      r={5}
                      fill={s.color}
                      stroke="var(--color-surface)"
                      strokeWidth={2}
                    />
                  )}
                </g>
              );
            })}
          </svg>
          {hover !== null && (
            <div
              className="pointer-events-none absolute top-2 z-10 rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-md"
              style={{ left: Math.min(Math.max(sx(hover) - 70, 0), width - 150) }}
            >
              <p className="mb-1 text-ink-muted">{formatX(hover)}</p>
              {series.map((s) => {
                const p = s.points.find((q) => q.x === hover);
                return (
                  p && (
                    <p key={s.label} className="flex items-center gap-1.5 tabular-nums">
                      <span className="size-2 rounded-full" style={{ background: s.color }} />
                      {s.label} <span className="font-medium">{fmt(p.y)}</span>
                      {unit && <span className="text-ink-muted">{unit}</span>}
                    </p>
                  )
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
