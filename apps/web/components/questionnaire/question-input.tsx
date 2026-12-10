'use client';

import type { AnswerValue, Question } from '@yangbenbu/shared';
import { Textarea } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/** 問卷題目輸入（診所平板與病患 LINE 共用） */
const choice =
  'min-h-12 rounded-xl border-2 px-4 py-2.5 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-jade-100';
const chosen = 'border-jade-600 bg-jade-50 font-medium text-jade-800';
const idle = 'border-line bg-surface hover:border-jade-200';

export function QuestionInput({
  q,
  value,
  onChange,
}: {
  q: Question;
  value: AnswerValue | undefined;
  onChange: (v: AnswerValue | undefined) => void;
}) {
  switch (q.type) {
    case 'scale': {
      const steps = Array.from({ length: q.max - q.min + 1 }, (_, i) => q.min + i);
      return (
        <div className="grid grid-cols-5 gap-2" role="radiogroup" aria-label={q.text}>
          {steps.map((v, i) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={value === v}
              onClick={() => onChange(v)}
              className={cn(
                choice,
                'px-1 text-center text-sm sm:text-base',
                value === v ? chosen : idle,
              )}
            >
              {q.labels?.[i] ?? v}
            </button>
          ))}
        </div>
      );
    }
    case 'single':
      return (
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={q.text}>
          {q.options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={value === o.value}
              onClick={() => onChange(o.value)}
              className={cn(choice, value === o.value ? chosen : idle)}
            >
              {o.label}
            </button>
          ))}
        </div>
      );
    case 'multi': {
      const list = Array.isArray(value) ? value : [];
      return (
        <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label={q.text}>
          {q.options.map((o) => {
            const on = list.includes(o.value);
            return (
              <button
                key={o.value}
                type="button"
                role="checkbox"
                aria-checked={on}
                onClick={() =>
                  onChange(on ? list.filter((x) => x !== o.value) : [...list, o.value])
                }
                className={cn(choice, on ? chosen : idle)}
              >
                {on ? '✓ ' : ''}
                {o.label}
              </button>
            );
          })}
        </div>
      );
    }
    case 'number':
      return (
        <div className="flex items-center gap-3">
          <Input
            type="number"
            inputMode="decimal"
            step="0.5"
            min={q.min}
            max={q.max}
            aria-label={q.text}
            className="h-12 w-40 text-lg"
            value={typeof value === 'number' ? value : ''}
            onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
          />
          {q.unit && <span className="text-lg text-ink-muted">{q.unit}</span>}
        </div>
      );
    case 'text':
      return (
        <Textarea
          aria-label={q.text}
          rows={3}
          maxLength={q.maxLength}
          className="text-base"
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value)}
        />
      );
  }
}
