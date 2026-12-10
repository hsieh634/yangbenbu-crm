'use client';

import { useQuery } from '@tanstack/react-query';
import { localDate, type MeProfile } from '@yangbenbu/shared';
import { useParams } from 'next/navigation';
import { api } from '@/lib/api';

/** 病患端網址中的診所代碼（/liff/[clinic]/...） */
export function useClinicSlug(): string {
  return useParams<{ clinic: string }>().clinic;
}

/** 病患端頁面路徑 */
export function useLiffHref() {
  const slug = useClinicSlug();
  return (path = '') => `/liff/${slug}${path}`;
}

export function useProfile() {
  return useQuery({
    queryKey: ['me', 'profile'],
    queryFn: () => api<MeProfile>('/me'),
    staleTime: 60_000,
  });
}

/** 依診所時區（台北）的今天 */
export function todayInTaipei(): string {
  return localDate(new Date());
}
