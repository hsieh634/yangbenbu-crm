'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FOLLOW_UP_CHANNEL_LABELS,
  QUESTION_TYPES,
  type CarePlanTemplateItem,
  type Question,
  type QuestionnaireDefinition,
  type QuestionnaireTemplateItem,
  type QuestionType,
} from '@yangbenbu/shared';
import { ArrowDown, ArrowUp, Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { RequirePermission } from '@/components/shell/guards';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Alert, PageHeader, Skeleton } from '@/components/ui/feedback';
import { Select, Textarea } from '@/components/ui/form';
import { Input, Label } from '@/components/ui/input';
import { Table, Td, Th } from '@/components/ui/table';
import { useToast } from '@/components/ui/toast';
import { ApiError, api } from '@/lib/api';

const TYPE_LABELS: Record<QuestionType, string> = {
  single: '單選',
  multi: '多選',
  scale: '量表',
  number: '數字',
  text: '文字',
};
const SCORING_LABELS = { none: '不計分', percent: '各面向百分比', ccmq: '中醫體質判定' } as const;
const FREQ = ['沒有', '很少', '有時', '經常', '總是'];

function apiErrors(err: unknown): string[] {
  if (!(err instanceof ApiError)) return ['儲存失敗'];
  return err.problem?.errors?.length
    ? err.problem.errors.map((e) => `${e.path ? `${e.path}：` : ''}${e.message}`)
    : [err.message];
}

/** 選項以「每行：顯示文字|分數」編輯 */
const optionsToText = (q: Question) =>
  'options' in q ? q.options.map((o) => `${o.label}|${o.score}`).join('\n') : '';
const textToOptions = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l, i) => {
      const [label, score] = l.split('|');
      return { value: `o${i + 1}`, label: label!.trim(), score: Number(score ?? 0) || 0 };
    });

function newQuestion(index: number, type: QuestionType = 'scale'): Question {
  const base = { id: `q${index}`, text: '', required: true };
  switch (type) {
    case 'scale':
      return { ...base, type, min: 1, max: 5, labels: FREQ, reverse: false };
    case 'single':
    case 'multi':
      return {
        ...base,
        type,
        options: [
          { value: 'o1', label: '是', score: 1 },
          { value: 'o2', label: '否', score: 0 },
        ],
      };
    case 'number':
      return { ...base, type };
    case 'text':
      return { ...base, type, required: false, maxLength: 500 };
  }
}

function QuestionnaireEditor({
  initial,
  onClose,
}: {
  initial: {
    id: string | null;
    code: string;
    name: string;
    description: string;
    definition: QuestionnaireDefinition;
  };
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [code, setCode] = useState(initial.code);
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [def, setDef] = useState<QuestionnaireDefinition>(initial.definition);
  const dims = def.scoring.method === 'none' ? [] : def.scoring.dimensions;

  const setQ = (i: number, patch: Partial<Question>) =>
    setDef({
      ...def,
      questions: def.questions.map((q, j) => (j === i ? ({ ...q, ...patch } as Question) : q)),
    });
  const move = (i: number, d: -1 | 1) => {
    const qs = [...def.questions];
    const [q] = qs.splice(i, 1);
    qs.splice(i + d, 0, q!);
    setDef({ ...def, questions: qs });
  };

  const save = useMutation({
    mutationFn: () =>
      initial.id
        ? api(`/questionnaire-templates/${initial.id}`, {
            method: 'PATCH',
            json: { code, name, description, definition: def },
          })
        : api('/questionnaire-templates', {
            method: 'POST',
            json: { code, name, description, definition: def },
          }),
    onSuccess: () => {
      toast('問卷範本已儲存');
      void qc.invalidateQueries({ queryKey: ['questionnaire-templates'] });
      onClose();
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      className="max-w-4xl"
      title={initial.id ? `編輯問卷：${initial.name}` : '新增問卷範本'}
      description="修改題目後版本號 +1；已填寫的問卷保留當時的題目，不受影響。"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button disabled={save.isPending} onClick={() => save.mutate()}>
            儲存
          </Button>
        </>
      }
    >
      {save.error && (
        <Alert className="mb-3">
          {apiErrors(save.error)
            .slice(0, 5)
            .map((e) => (
              <div key={e}>{e}</div>
            ))}
        </Alert>
      )}
      <div className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <Label htmlFor="qt-code">代碼</Label>
            <Input
              id="qt-code"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
            />
          </div>
          <div className="sm:col-span-2">
            <Label htmlFor="qt-name">名稱</Label>
            <Input id="qt-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="sm:col-span-3">
            <Label htmlFor="qt-desc">說明</Label>
            <Input
              id="qt-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
        </div>

        <div className="rounded-lg border border-line p-3">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <Label htmlFor="qt-scoring">計分方式</Label>
              <Select
                id="qt-scoring"
                value={def.scoring.method}
                onChange={(e) => {
                  const method = e.target.value as keyof typeof SCORING_LABELS;
                  setDef({
                    ...def,
                    scoring:
                      method === 'none'
                        ? { method }
                        : {
                            method,
                            dimensions: dims.length ? dims : [{ key: 'total', label: '總分' }],
                          },
                  });
                }}
              >
                {Object.entries(SCORING_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </Select>
            </div>
            {def.scoring.method !== 'none' && (
              <div className="min-w-64 flex-1">
                <Label htmlFor="qt-dims">面向（每行：代碼|名稱）</Label>
                <Textarea
                  id="qt-dims"
                  rows={Math.min(9, Math.max(2, dims.length))}
                  value={dims
                    .map((d) => `${d.key}|${d.label}${d.balanced ? '|平和' : ''}`)
                    .join('\n')}
                  onChange={(e) => {
                    const next = e.target.value
                      .split('\n')
                      .filter((l) => l.trim())
                      .map((l) => {
                        const [key, label, flag] = l.split('|').map((x) => x.trim());
                        return {
                          key: key!,
                          label: label ?? key!,
                          ...(flag ? { balanced: true } : {}),
                        };
                      });
                    setDef({
                      ...def,
                      scoring: {
                        method: def.scoring.method as 'ccmq' | 'percent',
                        dimensions: next,
                      },
                    });
                  }}
                />
              </div>
            )}
          </div>
        </div>

        <ol className="space-y-3">
          {def.questions.map((q, i) => (
            <li key={i} className="rounded-lg border border-line p-3">
              <div className="flex flex-wrap items-start gap-2">
                <span className="mt-2 w-6 text-sm text-ink-muted tabular-nums">{i + 1}.</span>
                <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[6rem_1fr_6rem_8rem]">
                  <Input
                    aria-label="題目代碼"
                    value={q.id}
                    onChange={(e) => setQ(i, { id: e.target.value })}
                  />
                  <Input
                    aria-label="題目"
                    value={q.text}
                    placeholder="題目內容"
                    onChange={(e) => setQ(i, { text: e.target.value })}
                  />
                  <Select
                    aria-label="題型"
                    value={q.type}
                    onChange={(e) => {
                      const nq = newQuestion(i + 1, e.target.value as QuestionType);
                      setDef({
                        ...def,
                        questions: def.questions.map((x, j) =>
                          j === i
                            ? ({
                                ...nq,
                                id: q.id,
                                text: q.text,
                                dimension: q.dimension,
                              } as Question)
                            : x,
                        ),
                      });
                    }}
                  >
                    {QUESTION_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {TYPE_LABELS[t]}
                      </option>
                    ))}
                  </Select>
                  <Select
                    aria-label="面向"
                    value={q.dimension ?? ''}
                    onChange={(e) => setQ(i, { dimension: e.target.value || undefined })}
                  >
                    <option value="">不計分</option>
                    {dims.map((d) => (
                      <option key={d.key} value={d.key}>
                        {d.label}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="flex">
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="上移"
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="下移"
                    disabled={i === def.questions.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="刪除題目"
                    onClick={() =>
                      setDef({ ...def, questions: def.questions.filter((_, j) => j !== i) })
                    }
                  >
                    <Trash2 />
                  </Button>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-start gap-4 pl-8 text-sm">
                <label className="inline-flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={q.required}
                    onChange={(e) => setQ(i, { required: e.target.checked })}
                  />{' '}
                  必填
                </label>
                {q.type === 'scale' && (
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={q.reverse}
                      onChange={(e) => setQ(i, { reverse: e.target.checked })}
                    />{' '}
                    反向計分
                  </label>
                )}
                {q.type === 'number' && (
                  <Input
                    aria-label="單位"
                    className="h-8 w-28"
                    placeholder="單位"
                    value={q.unit ?? ''}
                    onChange={(e) => setQ(i, { unit: e.target.value || undefined })}
                  />
                )}
                {(q.type === 'single' || q.type === 'multi') && (
                  <Textarea
                    aria-label="選項"
                    className="min-w-64 flex-1"
                    rows={Math.max(2, q.options.length)}
                    defaultValue={optionsToText(q)}
                    placeholder="每行一個選項：顯示文字|分數"
                    onBlur={(e) => setQ(i, { options: textToOptions(e.target.value) })}
                  />
                )}
              </div>
            </li>
          ))}
        </ol>
        <Button
          variant="secondary"
          onClick={() =>
            setDef({ ...def, questions: [...def.questions, newQuestion(def.questions.length + 1)] })
          }
        >
          <Plus /> 新增題目
        </Button>
      </div>
    </Dialog>
  );
}

function CarePlanTemplateEditor({
  initial,
  onClose,
}: {
  initial: CarePlanTemplateItem | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [name, setName] = useState(initial?.name ?? '');
  const [weeks, setWeeks] = useState(initial?.durationWeeks ?? 8);
  const [description, setDescription] = useState(initial?.description ?? '');
  const [goals, setGoals] = useState(initial?.content.goals ?? '');
  const [treatment, setTreatment] = useState(initial?.content.treatment ?? '');
  const [dietDo, setDietDo] = useState(initial?.content.dietDo.join('\n') ?? '');
  const [dietAvoid, setDietAvoid] = useState(initial?.content.dietAvoid.join('\n') ?? '');
  const [lifestyle, setLifestyle] = useState(initial?.content.lifestyle.join('\n') ?? '');
  const [followUps, setFollowUps] = useState(
    initial?.content.followUps.map((n) => `${n.dayOffset}|${n.title}|${n.channel}`).join('\n') ??
      '',
  );
  const [afterVisit, setAfterVisit] = useState(initial?.content.afterVisitDays?.toString() ?? '');
  const lines = (v: string) =>
    v
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name,
        durationWeeks: weeks,
        description: description || null,
        content: {
          goals,
          treatment,
          dietDo: lines(dietDo),
          dietAvoid: lines(dietAvoid),
          lifestyle: lines(lifestyle),
          followUps: lines(followUps).map((l) => {
            const [d, t, c] = l.split('|').map((x) => x.trim());
            return { dayOffset: Number(d), title: t ?? '', channel: c || 'PHONE' };
          }),
          afterVisitDays: afterVisit ? Number(afterVisit) : null,
        },
      };
      return initial
        ? api(`/care-plan-templates/${initial.id}`, { method: 'PATCH', json: body })
        : api('/care-plan-templates', { method: 'POST', json: body });
    },
    onSuccess: () => {
      toast('方案範本已儲存');
      void qc.invalidateQueries({ queryKey: ['care-plan-templates'] });
      onClose();
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      className="max-w-2xl"
      title={initial ? `編輯範本：${initial.name}` : '新增調理方案範本'}
      footer={
        <Button disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>
          儲存
        </Button>
      }
    >
      {save.error && (
        <Alert className="mb-3">
          {apiErrors(save.error)
            .slice(0, 5)
            .map((e) => (
              <div key={e}>{e}</div>
            ))}
        </Alert>
      )}
      <div className="grid gap-3 sm:grid-cols-4">
        <div className="sm:col-span-3">
          <Label htmlFor="ct-name">名稱</Label>
          <Input id="ct-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="ct-weeks">週數</Label>
          <Input
            id="ct-weeks"
            type="number"
            min={1}
            value={weeks}
            onChange={(e) => setWeeks(Number(e.target.value))}
          />
        </div>
        <div className="sm:col-span-4">
          <Label htmlFor="ct-desc">適用情況</Label>
          <Input
            id="ct-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="ct-goals">調理目標</Label>
          <Textarea
            id="ct-goals"
            rows={2}
            value={goals}
            onChange={(e) => setGoals(e.target.value)}
          />
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="ct-treat">療程建議</Label>
          <Textarea
            id="ct-treat"
            rows={2}
            value={treatment}
            onChange={(e) => setTreatment(e.target.value)}
          />
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="ct-do">飲食宜（每行一項）</Label>
          <Textarea
            id="ct-do"
            rows={3}
            value={dietDo}
            onChange={(e) => setDietDo(e.target.value)}
          />
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="ct-avoid">飲食忌（每行一項）</Label>
          <Textarea
            id="ct-avoid"
            rows={3}
            value={dietAvoid}
            onChange={(e) => setDietAvoid(e.target.value)}
          />
        </div>
        <div className="sm:col-span-4">
          <Label htmlFor="ct-life">生活建議（每行一項）</Label>
          <Textarea
            id="ct-life"
            rows={3}
            value={lifestyle}
            onChange={(e) => setLifestyle(e.target.value)}
          />
        </div>
        <div className="sm:col-span-3">
          <Label htmlFor="ct-fu">追蹤節點（每行：第幾天|內容|PHONE／LINE／IN_PERSON）</Label>
          <Textarea
            id="ct-fu"
            rows={4}
            className="font-mono text-xs"
            value={followUps}
            onChange={(e) => setFollowUps(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="ct-after">就診後第幾天關懷</Label>
          <Input
            id="ct-after"
            type="number"
            min={1}
            max={30}
            placeholder="不設定"
            value={afterVisit}
            onChange={(e) => setAfterVisit(e.target.value)}
          />
        </div>
      </div>
    </Dialog>
  );
}

function Templates() {
  const { data: questionnaires, isPending: qPending } = useQuery({
    queryKey: ['questionnaire-templates', 'all'],
    queryFn: () => api<QuestionnaireTemplateItem[]>('/questionnaire-templates?all=true'),
  });
  const { data: plans, isPending: pPending } = useQuery({
    queryKey: ['care-plan-templates'],
    queryFn: () => api<CarePlanTemplateItem[]>('/care-plan-templates'),
  });
  const [qEditing, setQEditing] = useState<
    Parameters<typeof QuestionnaireEditor>[0]['initial'] | null
  >(null);
  const [pEditing, setPEditing] = useState<CarePlanTemplateItem | 'new' | null>(null);

  return (
    <>
      <PageHeader title="問卷與方案範本" />
      <div className="space-y-6">
        <Card>
          <CardHeader className="flex items-center justify-between">
            <CardTitle>問卷範本</CardTitle>
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                setQEditing({
                  id: null,
                  code: 'CUSTOM',
                  name: '',
                  description: '',
                  definition: { questions: [newQuestion(1)], scoring: { method: 'none' } },
                })
              }
            >
              <Plus /> 新增
            </Button>
          </CardHeader>
          {qPending ? (
            <Skeleton className="m-5 h-24" />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>名稱</Th>
                  <Th className="hidden sm:table-cell">代碼</Th>
                  <Th>題數</Th>
                  <Th className="hidden md:table-cell">計分</Th>
                  <Th>版本</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {questionnaires?.map((t) => (
                  <tr key={t.id}>
                    <Td>
                      {t.name}
                      {t.isBuiltIn && <Badge className="ml-2">內建</Badge>}
                      {!t.isActive && <Badge className="ml-2">停用</Badge>}
                    </Td>
                    <Td className="hidden font-mono text-xs sm:table-cell">{t.code}</Td>
                    <Td>{t.questionCount}</Td>
                    <Td className="hidden md:table-cell">{SCORING_LABELS[t.scoringMethod]}</Td>
                    <Td>v{t.version}</Td>
                    <Td className="text-right">
                      {t.isBuiltIn ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setQEditing({
                              id: null,
                              code: `${t.code}_CUSTOM`,
                              name: `${t.name}（本院版）`,
                              description: t.description ?? '',
                              definition: t.definition,
                            })
                          }
                        >
                          <Copy /> 複製
                        </Button>
                      ) : (
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={`編輯${t.name}`}
                          onClick={() =>
                            setQEditing({
                              id: t.id,
                              code: t.code,
                              name: t.name,
                              description: t.description ?? '',
                              definition: t.definition,
                            })
                          }
                        >
                          <Pencil />
                        </Button>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        <Card>
          <CardHeader className="flex items-center justify-between">
            <CardTitle>調理方案範本</CardTitle>
            <Button size="sm" variant="secondary" onClick={() => setPEditing('new')}>
              <Plus /> 新增
            </Button>
          </CardHeader>
          {pPending ? (
            <Skeleton className="m-5 h-24" />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>名稱</Th>
                  <Th>週數</Th>
                  <Th className="hidden md:table-cell">追蹤節點</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {plans?.map((t) => (
                  <tr key={t.id}>
                    <Td>
                      {t.name}
                      {t.description && (
                        <span className="ml-2 text-xs text-ink-muted">{t.description}</span>
                      )}
                    </Td>
                    <Td>{t.durationWeeks}</Td>
                    <Td className="hidden text-xs text-ink-muted md:table-cell">
                      {t.content.followUps
                        .map(
                          (n) => `第 ${n.dayOffset} 天（${FOLLOW_UP_CHANNEL_LABELS[n.channel]}）`,
                        )
                        .join('、')}
                    </Td>
                    <Td className="text-right">
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`編輯${t.name}`}
                        onClick={() => setPEditing(t)}
                      >
                        <Pencil />
                      </Button>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      </div>
      {qEditing && <QuestionnaireEditor initial={qEditing} onClose={() => setQEditing(null)} />}
      {pEditing && (
        <CarePlanTemplateEditor
          initial={pEditing === 'new' ? null : pEditing}
          onClose={() => setPEditing(null)}
        />
      )}
    </>
  );
}

export default function TemplatesPage() {
  return (
    <RequirePermission permission="settings:manage">
      <Templates />
    </RequirePermission>
  );
}
