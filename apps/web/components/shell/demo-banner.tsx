'use client';

import { useQuery } from '@tanstack/react-query';
import { Info } from 'lucide-react';
import Link from 'next/link';
import { api } from '@/lib/api';

/** 示範站提示：資料為虛構、所有訪客共用，避免試用者輸入真實病患資料 */
export function DemoBanner() {
  const { data } = useQuery({
    queryKey: ['auth', 'options'],
    queryFn: () => api<{ demoMode: boolean }>('/auth/options'),
    staleTime: Infinity,
  });
  if (!data?.demoMode) return null;
  return (
    <div
      role="note"
      className="flex items-center justify-center gap-2 bg-ochre-100 px-4 py-1.5 text-center text-xs text-ochre-700"
    >
      <Info className="size-3.5 shrink-0" />
      <span>
        示範環境：資料皆為虛構，且由所有試用者共用。請勿輸入真實病患資料。
        <Link
          href="/guide"
          target="_blank"
          className="ml-1.5 font-medium underline underline-offset-2"
        >
          試用指南
        </Link>
      </span>
    </div>
  );
}
