'use client';

import { useQuery } from '@tanstack/react-query';
import type { MeInvite } from '@yangbenbu/shared';
import { ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { PatientHeader, Section } from '@/components/liff/tab-bar';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { api } from '@/lib/api';
import { useLiffHref } from '@/lib/patient';

export default function PatientQuestionnairesPage() {
  const href = useLiffHref();
  const { data, isPending, error } = useQuery({
    queryKey: ['me', 'questionnaires'],
    queryFn: () => api<MeInvite[]>('/me/questionnaires'),
  });
  return (
    <div className="space-y-4 px-5">
      <PatientHeader title="待填問卷" />
      {error ? (
        <Alert>{error.message}</Alert>
      ) : isPending ? (
        <Skeleton className="h-24" />
      ) : data.length === 0 ? (
        <Section>
          <p className="text-sm text-ink-muted">目前沒有需要填寫的問卷，謝謝您。</p>
        </Section>
      ) : (
        data.map((i) => (
          <Link key={i.id} href={href(`/questionnaires/${i.id}`)} className="block">
            <Section className="flex items-center gap-3">
              <div className="flex-1">
                <p className="font-medium">{i.template.name}</p>
                {i.template.description && (
                  <p className="mt-0.5 text-sm text-ink-muted">{i.template.description}</p>
                )}
                <p className="mt-1 text-xs text-ink-muted">
                  {i.hasDraft ? '已填寫一部分・' : ''}請於 {i.expiresAt.slice(0, 10)} 前完成
                </p>
              </div>
              <ChevronRight className="size-5 text-ink-muted" />
            </Section>
          </Link>
        ))
      )}
    </div>
  );
}
