'use client';

import type { ReactNode } from 'react';
import { TabBar } from '@/components/liff/tab-bar';
import { Skeleton } from '@/components/ui/feedback';
import { useProfile } from '@/lib/patient';

/** 已登入且已綁定的病患頁面（未登入或未綁定時，由全域錯誤處理導向入口／綁定頁） */
export default function PatientAppLayout({ children }: { children: ReactNode }) {
  const profile = useProfile();
  if (!profile.data?.bound) {
    return (
      <div className="space-y-3 p-5">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-40" />
      </div>
    );
  }
  return (
    <>
      <main className="pb-24">{children}</main>
      <TabBar />
    </>
  );
}
