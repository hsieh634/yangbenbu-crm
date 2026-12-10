'use client';

import { ArrowLeft, Check, Info, KeyRound, RotateCcw, Smartphone } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Logo } from '@/components/shell/logo';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import {
  TRIAL_CHECKLIST,
  TRIAL_PASSWORD,
  TRIAL_SCENARIOS,
  type TrialScenario,
} from '@/lib/trial-guide';

const STORAGE_KEY = 'yb-trial-guide-done';

/** 勾選進度只存在試用者自己的瀏覽器；無痕模式或封鎖儲存時仍可正常使用 */
function loadDone(): Set<string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function saveDone(done: Set<string>) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...done]));
  } catch {
    // 無法儲存時只影響重新整理後的勾選狀態
  }
}

export function TrialGuide() {
  const [done, setDone] = useState<Set<string>>(new Set());
  useEffect(() => setDone(loadDone()), []);

  function toggle(key: string) {
    setDone((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveDone(next);
      return next;
    });
  }

  function reset() {
    const next = new Set<string>();
    saveDone(next);
    setDone(next);
  }

  const total = TRIAL_SCENARIOS.reduce((n, s) => n + s.steps.length, 0);
  const minutes = TRIAL_SCENARIOS.reduce((n, s) => n + s.minutes, 0);

  return (
    <div className="min-h-dvh bg-paper">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <Logo />
          <Link
            href="/login"
            className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-jade-700 hover:bg-jade-50"
          >
            <ArrowLeft className="size-4" />
            前往登入
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-8 sm:px-6 sm:py-12">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">試用指南</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-ink-muted sm:text-base">
          依診所的實際角色分成 {TRIAL_SCENARIOS.length} 段情境，每段都寫好要做什麼、應該看到什麼。
          全部走完約 {minutes} 分鐘，也可以只挑和您最相關的角色。
        </p>

        <Card className="mt-6 grid gap-4 p-5 sm:grid-cols-3">
          <Fact icon={<KeyRound />} label="示範帳號密碼">
            <code className="rounded bg-paper px-1.5 py-0.5">{TRIAL_PASSWORD}</code>
            <span className="block text-xs text-ink-muted">登入頁點選帳號即可帶入</span>
          </Fact>
          <Fact icon={<Smartphone />} label="病患端（LINE）">
            <Link
              href="/liff/demo-yangben"
              className="text-jade-700 underline-offset-2 hover:underline"
            >
              /liff/demo-yangben
            </Link>
            <span className="block text-xs text-ink-muted">建議用手機開啟</span>
          </Fact>
          <Fact icon={<Info />} label="資料">
            所有資料皆為虛構
            <span className="block text-xs text-ink-muted">
              所有試用者共用，請勿輸入真實病患資料
            </span>
          </Fact>
        </Card>

        <p className="mt-3 text-xs leading-relaxed text-ink-muted">
          看板上的示範病患會隨時間自動推進（報到 → 看診 →
          完成），任何時候打開都有進行中的病患；您操作過的卡片不會被自動改動。
        </p>

        <div className="mt-6 flex items-center justify-between gap-3">
          <p className="text-sm text-ink-muted" aria-live="polite">
            已完成 <span className="font-semibold text-ink">{done.size}</span> / {total} 個步驟
          </p>
          {done.size > 0 && (
            <button
              type="button"
              onClick={reset}
              className="inline-flex items-center gap-1 text-sm text-ink-muted hover:text-ink"
            >
              <RotateCcw className="size-3.5" />
              清除勾選
            </button>
          )}
        </div>

        <ol className="mt-3 space-y-5">
          {TRIAL_SCENARIOS.map((s, i) => (
            <Scenario key={s.id} index={i} scenario={s} done={done} onToggle={toggle} />
          ))}
        </ol>

        <Card className="mt-8 p-5">
          <h2 className="text-base font-semibold">評估時可以一併確認</h2>
          <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-ink-muted">
            {TRIAL_CHECKLIST.map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ul>
        </Card>
      </main>
    </div>
  );
}

function Fact({
  icon,
  label,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex gap-3">
      <span className="mt-0.5 text-jade-600 [&>svg]:size-5">{icon}</span>
      <div className="min-w-0 text-sm">
        <p className="text-xs font-medium text-ink-muted">{label}</p>
        <div className="mt-0.5 break-words">{children}</div>
      </div>
    </div>
  );
}

function Scenario({
  index,
  scenario: s,
  done,
  onToggle,
}: {
  index: number;
  scenario: TrialScenario;
  done: Set<string>;
  onToggle: (key: string) => void;
}) {
  const finished = s.steps.filter((_, j) => done.has(`${s.id}:${j}`)).length;
  return (
    <li>
      <Card id={s.id} className="scroll-mt-6">
        <div className="border-b border-line px-5 py-4">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h2 className="text-base font-semibold sm:text-lg">
              <span className="mr-2 text-jade-600">{String.fromCharCode(65 + index)}.</span>
              {s.title}
            </h2>
            <span className="text-xs text-ink-muted">
              約 {s.minutes} 分鐘・{finished}/{s.steps.length}
            </span>
          </div>
          <p className="mt-1.5 text-sm text-ink-muted">{s.goal}</p>
          <p className="mt-2 break-words text-sm">
            <span className="text-ink-muted">登入：</span>
            <span className="font-medium">{s.account}</span>
          </p>
        </div>
        <ol className="divide-y divide-line">
          {s.steps.map((step, j) => {
            const key = `${s.id}:${j}`;
            const checked = done.has(key);
            return (
              <li key={key}>
                <label className="flex cursor-pointer gap-3 px-5 py-3.5 hover:bg-paper/60">
                  <input
                    type="checkbox"
                    className="peer sr-only"
                    checked={checked}
                    onChange={() => onToggle(key)}
                  />
                  <span
                    aria-hidden
                    className={cn(
                      'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border peer-focus-visible:ring-2 peer-focus-visible:ring-jade-500',
                      checked
                        ? 'border-jade-600 bg-jade-600 text-white'
                        : 'border-line bg-surface text-transparent',
                    )}
                  >
                    <Check className="size-3.5" strokeWidth={3} />
                  </span>
                  <span className="min-w-0 text-sm leading-relaxed">
                    <span
                      className={cn(
                        checked && 'text-ink-muted line-through decoration-ink-muted/40',
                      )}
                    >
                      {step.do}
                    </span>
                    {step.expect && (
                      <span className="mt-1 block text-ink-muted">
                        <span className="font-medium text-jade-700">應看到：</span>
                        {step.expect}
                      </span>
                    )}
                  </span>
                </label>
              </li>
            );
          })}
        </ol>
      </Card>
    </li>
  );
}
