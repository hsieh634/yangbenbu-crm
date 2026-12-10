'use client';

import { CalendarDays, HeartPulse, House, Leaf, UserRound } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useLiffHref } from '@/lib/patient';
import { cn } from '@/lib/utils';

const TABS = [
  { path: '/home', label: '首頁', icon: House },
  { path: '/appointments', label: '預約', icon: CalendarDays },
  { path: '/records', label: '紀錄', icon: HeartPulse },
  { path: '/plan', label: '方案', icon: Leaf },
  { path: '/me', label: '我的', icon: UserRound },
];

export function TabBar() {
  const href = useLiffHref();
  const pathname = usePathname();
  return (
    <nav
      data-tab-bar
      aria-label="主要功能"
      className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur"
    >
      <ul className="mx-auto grid max-w-md grid-cols-5">
        {TABS.map(({ path, label, icon: Icon }) => {
          const active = pathname.startsWith(href(path));
          return (
            <li key={path}>
              <Link
                href={href(path)}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex flex-col items-center gap-0.5 py-2 text-xs',
                  active ? 'font-medium text-jade-700' : 'text-ink-muted',
                )}
              >
                <Icon className="size-5" strokeWidth={active ? 2.25 : 1.75} />
                {label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** 病患端頁面標題列 */
export function PatientHeader({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <header className="flex items-center justify-between gap-3 pt-6 pb-4">
      <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
      {children}
    </header>
  );
}

/** 病患端卡片區塊 */
export function Section({
  title,
  action,
  children,
  className,
}: {
  title?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('rounded-2xl border border-line bg-surface p-4', className)}>
      {(title || action) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          {title && <h2 className="font-semibold">{title}</h2>}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

/** 剩餘量進度條（療程堂數等） */
export function Progress({ value, max, label }: { value: number; max: number; label: string }) {
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
      className="h-2 rounded-full bg-jade-50"
    >
      <div
        className="h-full rounded-full bg-jade-600"
        style={{ width: `${Math.min(100, (value / Math.max(1, max)) * 100)}%` }}
      />
    </div>
  );
}
