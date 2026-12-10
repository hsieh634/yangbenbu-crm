'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  APPOINTMENT_STATUS_LABELS,
  MAX_PATIENT_UPCOMING,
  addDays,
  localDate,
  weekdayOf,
  type AvailabilityResponse,
  type AvailabilitySlot,
  type MeAppointment,
  type StaffRef,
} from '@yangbenbu/shared';
import { useState } from 'react';
import { PatientHeader, Section } from '@/components/liff/tab-bar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { useToast } from '@/components/ui/toast';
import { api } from '@/lib/api';
import { todayInTaipei } from '@/lib/patient';
import { cn, formatDay, formatTime } from '@/lib/utils';

const DAYS_AHEAD = 14;
const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

const when = (iso: string) => `${formatDay(localDate(new Date(iso)))} ${formatTime(iso)}`;

export default function PatientAppointmentsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const today = todayInTaipei();
  const [date, setDate] = useState(today);
  const [picked, setPicked] = useState<{ doctor: StaffRef; slot: AvailabilitySlot } | null>(null);
  const [cancelling, setCancelling] = useState<MeAppointment | null>(null);

  const list = useQuery({
    queryKey: ['me', 'appointments'],
    queryFn: () => api<{ upcoming: MeAppointment[]; past: MeAppointment[] }>('/me/appointments'),
  });
  const slots = useQuery({
    queryKey: ['me', 'availability', date],
    queryFn: () => api<AvailabilityResponse>(`/me/availability?date=${date}`),
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['me', 'appointments'] });
    void qc.invalidateQueries({ queryKey: ['me', 'availability'] });
    void qc.invalidateQueries({ queryKey: ['me', 'home'] });
  };
  const book = useMutation({
    mutationFn: (p: { doctor: StaffRef; slot: AvailabilitySlot }) =>
      api<MeAppointment>('/me/appointments', {
        method: 'POST',
        json: { doctorId: p.doctor.id, startAt: p.slot.startAt },
      }),
    onSuccess: () => {
      toast('預約成功，前一天會用 LINE 提醒您');
      setPicked(null);
      refresh();
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['me', 'availability'] }),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api(`/me/appointments/${id}/cancel`, { method: 'POST' }),
    onSuccess: () => {
      toast('已取消預約');
      setCancelling(null);
      refresh();
    },
  });

  const upcoming = list.data?.upcoming ?? [];
  const full = upcoming.length >= MAX_PATIENT_UPCOMING;
  const days = Array.from({ length: DAYS_AHEAD }, (_, i) => addDays(today, i));

  return (
    <div className="space-y-4 px-5">
      <PatientHeader title="預約" />

      <Section title="我的預約">
        {list.isPending ? (
          <Skeleton className="h-16" />
        ) : upcoming.length === 0 ? (
          <p className="text-sm text-ink-muted">目前沒有預約。</p>
        ) : (
          <ul className="divide-y divide-line">
            {upcoming.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-3 py-2.5">
                <div>
                  <p className="font-medium">{when(a.startAt)}</p>
                  <p className="text-sm text-ink-muted">
                    {a.doctor.name}醫師{a.service ? `・${a.service.name}` : ''}
                  </p>
                </div>
                {a.cancellable ? (
                  <Button variant="secondary" size="sm" onClick={() => setCancelling(a)}>
                    取消
                  </Button>
                ) : (
                  <span className="text-xs text-ink-muted">如需取消請來電</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="線上預約">
        {full ? (
          <p className="text-sm text-ink-muted">
            線上最多保留 {MAX_PATIENT_UPCOMING} 筆預約，如需更多請洽櫃檯。
          </p>
        ) : (
          <>
            <div
              className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1"
              role="radiogroup"
              aria-label="選擇日期"
            >
              {days.map((d) => (
                <button
                  key={d}
                  type="button"
                  role="radio"
                  aria-checked={d === date}
                  onClick={() => setDate(d)}
                  className={cn(
                    'flex w-14 shrink-0 flex-col items-center rounded-xl border py-2 text-sm',
                    d === date ? 'border-jade-700 bg-jade-700 text-white' : 'border-line text-ink',
                  )}
                >
                  <span className="text-xs opacity-80">
                    {d === today ? '今天' : `週${WEEKDAY[weekdayOf(d)]}`}
                  </span>
                  <span className="text-base font-semibold tabular-nums">{Number(d.slice(8))}</span>
                </button>
              ))}
            </div>

            <div className="mt-4 space-y-4">
              {slots.isPending ? (
                <Skeleton className="h-24" />
              ) : slots.error ? (
                <Alert>{slots.error.message}</Alert>
              ) : (
                slots.data.doctors.map(({ doctor, closedReason, slots: ss }) => (
                  <div key={doctor.id}>
                    <p className="mb-2 text-sm font-medium">{doctor.name}醫師</p>
                    {closedReason ? (
                      <p className="text-sm text-ink-muted">休診（{closedReason}）</p>
                    ) : ss.length === 0 ? (
                      <p className="text-sm text-ink-muted">本日無可預約時段</p>
                    ) : (
                      <div className="grid grid-cols-4 gap-2">
                        {ss.map((s) => {
                          const isFull = s.booked >= s.capacity;
                          return (
                            <button
                              key={s.startAt}
                              type="button"
                              disabled={isFull}
                              onClick={() => setPicked({ doctor, slot: s })}
                              className={cn(
                                'rounded-lg border py-2 text-sm tabular-nums',
                                isFull
                                  ? 'border-transparent bg-paper text-ink-muted line-through'
                                  : 'border-jade-200 text-jade-800 hover:bg-jade-50',
                              )}
                              aria-label={`${formatTime(s.startAt)}${isFull ? '（額滿）' : ''}`}
                            >
                              {formatTime(s.startAt)}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </Section>

      {list.data && list.data.past.length > 0 && (
        <Section title="過去的預約">
          <ul className="space-y-2 text-sm">
            {list.data.past.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-2">
                <span>
                  {when(a.startAt)}・{a.doctor.name}醫師
                </span>
                <Badge tone={a.status === 'CHECKED_IN' ? 'jade' : 'neutral'}>
                  {APPOINTMENT_STATUS_LABELS[a.status]}
                </Badge>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Dialog
        open={!!picked}
        onClose={() => {
          setPicked(null);
          book.reset();
        }}
        title="確認預約"
        footer={
          <>
            <Button variant="secondary" onClick={() => setPicked(null)}>
              返回
            </Button>
            <Button disabled={book.isPending} onClick={() => picked && book.mutate(picked)}>
              確認預約
            </Button>
          </>
        }
      >
        {picked && (
          <div className="space-y-3">
            <p className="text-lg font-semibold">{when(picked.slot.startAt)}</p>
            <p className="text-ink-muted">{picked.doctor.name}醫師</p>
            <p className="text-sm text-ink-muted">請於預約時間前 10 分鐘到診報到。</p>
            {book.error && <Alert>{book.error.message}</Alert>}
          </div>
        )}
      </Dialog>

      <Dialog
        open={!!cancelling}
        onClose={() => setCancelling(null)}
        title="取消預約"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCancelling(null)}>
              保留預約
            </Button>
            <Button
              variant="danger"
              disabled={cancel.isPending}
              onClick={() => cancelling && cancel.mutate(cancelling.id)}
            >
              確定取消
            </Button>
          </>
        }
      >
        {cancelling && (
          <div className="space-y-3">
            <p>
              確定要取消 {when(cancelling.startAt)} {cancelling.doctor.name}醫師的預約嗎？
            </p>
            {cancel.error && <Alert>{cancel.error.message}</Alert>}
          </div>
        )}
      </Dialog>
    </div>
  );
}
