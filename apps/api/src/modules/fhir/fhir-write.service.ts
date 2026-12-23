import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createAfterVisitTask, Prisma, type TenantTx, type VisitStatus } from '@yangbenbu/db';
import {
  clinicIdentifierSystem,
  FHIR_SYSTEMS,
  type FhirResource,
  LOINC_DIASTOLIC,
  LOINC_SYSTOLIC,
  OBSERVATION_FHIR,
  OBSERVATION_TYPES,
  observationCreateSchema,
  type ObservationType,
  VISIT_STATUS_LABELS,
} from '@yangbenbu/shared';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { lockRow } from '../../common/locks';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import { toFhirEncounter, toFhirObservation } from './fhir.mappers';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_IDENTIFIER = 200;

const LOINC_TO_TYPE = new Map(
  (Object.entries(OBSERVATION_TYPES) as [ObservationType, { loinc: string }][]).map(([t, s]) => [
    s.loinc,
    t,
  ]),
);

/** HIS 可以回寫的就診狀態：看過醫師後才能標為完成；尚未看診才能取消 */
const FINISH_FROM: readonly VisitStatus[] = ['IN_CONSULTATION', 'IN_TREATMENT', 'PENDING_CHECKOUT'];
const CANCEL_FROM: readonly VisitStatus[] = ['CHECKED_IN', 'WAITING'];
const STATUS_OF: Record<string, VisitStatus | undefined> = {
  finished: 'COMPLETED',
  cancelled: 'CANCELLED',
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const invalid = (message: string) =>
  new UnprocessableEntityException({ code: 'INVALID_RESOURCE', message });

/** Encounter 的版本：就診單最後更新時間（毫秒），作為 ETag 與 meta.versionId */
export const encounterVersion = (updatedAt: Date) => String(updatedAt.getTime());

/** If-Match: W/"123" 或 "123" → 123 */
function parseEtag(header: string | undefined): string | undefined {
  if (!header) return undefined;
  return /^(?:W\/)?"?([^"]+)"?$/.exec(header.trim())?.[1];
}

/** identifier → 「system|value」，作為冪等鍵 */
function identifierKey(identifier: unknown): string | undefined {
  const first = obj(arr(identifier)[0]);
  const system = str(first?.system);
  const value = str(first?.value);
  if (!system || !value) return undefined;
  const key = `${system}|${value}`;
  if (key.length > MAX_IDENTIFIER) throw invalid(`identifier 最長 ${MAX_IDENTIFIER} 字元`);
  return key;
}

function codings(concept: unknown) {
  return arr(obj(concept)?.coding)
    .map(obj)
    .filter((c): c is Json => !!c);
}
function loincOf(concept: unknown): string | undefined {
  return codings(concept).find((c) => c.system === FHIR_SYSTEMS.loinc)?.code as string | undefined;
}

/**
 * FHIR 寫入 API（HIS 回寫）。範圍刻意很小：
 * - 新增健康數據（Observation），以 HIS 的 identifier 防止重複寫入
 * - 把就診標為完成或取消（Encounter），並填入 HIS 就診序號；以版本號（If-Match）處理同時修改
 * 其他欄位以養本簿為準，不接受由外部覆寫。
 */
@Injectable()
export class FhirWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * 只接受金鑰：回寫的來源一律標示為 HIS。員工（包含管理者）登入時照畫面上的權限操作，
   * 不能藉由這裡繞過「健康數據只有醫師與健管師能寫」的規則。
   */
  private assertApiKey(auth: AuthContext) {
    if (!auth.apiKey)
      throw new ForbiddenException({
        code: 'API_KEY_REQUIRED',
        message: 'HIS 回寫只接受具「HIS 回寫」範圍的 API 金鑰',
      });
  }

  private clinic(auth: AuthContext) {
    return this.prisma.clinic.findUniqueOrThrow({ where: { id: auth.clinicId } });
  }

  /** subject：Patient/{id}，或以病歷號 identifier 指定 */
  private async resolvePatient(
    tx: TenantTx,
    subject: unknown,
    chartSystem: string,
  ): Promise<string> {
    const s = obj(subject);
    const reference = str(s?.reference);
    const ident = obj(s?.identifier);
    let patient: { id: string } | null = null;
    if (reference) {
      const id = /^Patient\/(.+)$/.exec(reference)?.[1];
      if (!id || !UUID.test(id)) throw invalid('subject.reference 必須是 Patient/{id}');
      patient = await tx.patient.findFirst({
        where: { id, deletedAt: null },
        select: { id: true },
      });
    } else if (ident && str(ident.value)) {
      if (ident.system !== chartSystem)
        throw invalid(`以 identifier 指定病患時，system 必須是 ${chartSystem}（病歷號）`);
      patient = await tx.patient.findFirst({
        where: { chartNo: str(ident.value), deletedAt: null },
        select: { id: true },
      });
    } else {
      throw invalid('請以 subject 指定病患');
    }
    if (!patient)
      throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: '找不到這位病患' });
    return patient.id;
  }

  /** 從 FHIR Observation 取出類型與數值，套用與畫面相同的範圍檢查 */
  private parseObservation(body: Json) {
    if (body.resourceType !== 'Observation') throw invalid('resourceType 必須是 Observation');
    if (!['final', 'amended', 'corrected'].includes(str(body.status) ?? ''))
      throw invalid('status 必須是 final、amended 或 corrected');
    const loinc = loincOf(body.code);
    const type = loinc ? LOINC_TO_TYPE.get(loinc) : undefined;
    if (!type)
      throw invalid(
        `不支援的 code，請使用 LOINC：${[...LOINC_TO_TYPE.entries()]
          .map(([c, t]) => `${c}（${OBSERVATION_TYPES[t].label}）`)
          .join('、')}`,
      );
    const effective = str(body.effectiveDateTime);
    if (!effective || !INSTANT.test(effective) || isNaN(Date.parse(effective)))
      throw invalid('effectiveDateTime 必須是含時區的時間，例如 2026-12-01T10:30:00+08:00');

    const spec = OBSERVATION_TYPES[type];
    const ucum = OBSERVATION_FHIR[type].ucum;
    const quantity = (q: unknown, label: string) => {
      const v = obj(q);
      const value = v?.value;
      if (typeof value !== 'number' || !Number.isFinite(value))
        throw invalid(`${label}缺少 valueQuantity.value`);
      const code = str(v?.code);
      const unit = str(v?.unit);
      if ((code && code !== ucum) || (!code && unit && unit !== spec.unit))
        throw invalid(`${label}的單位必須是 ${ucum}`);
      return value;
    };
    let value: number;
    let value2: number | null = null;
    if (type === 'BLOOD_PRESSURE') {
      const comps = arr(body.component).map(obj);
      const find = (code: string) => comps.find((c) => loincOf(c?.code) === code);
      value = quantity(find(LOINC_SYSTOLIC)?.valueQuantity, '收縮壓');
      value2 = quantity(find(LOINC_DIASTOLIC)?.valueQuantity, '舒張壓');
    } else {
      value = quantity(body.valueQuantity, spec.label);
    }
    const note = str(obj(arr(body.note)[0])?.text);
    const parsed = observationCreateSchema.safeParse({
      type,
      value,
      value2,
      observedAt: effective,
      note: note?.slice(0, 200),
    });
    if (!parsed.success) throw invalid(parsed.error.issues.map((i) => i.message).join('；'));
    const observedAt = new Date(effective);
    if (observedAt.getTime() > Date.now() + 5 * 60_000) throw invalid('測量時間不能是未來');
    return { ...parsed.data, observedAt };
  }

  /**
   * POST /Observation。帶 If-None-Exist: identifier=system|value 時為條件式新增：
   * 已存在就回傳原本那筆（200），不重複寫入。
   */
  async createObservation(
    auth: AuthContext,
    meta: RequestMeta,
    body: unknown,
    ifNoneExist: string | undefined,
  ): Promise<{ created: boolean; resource: FhirResource }> {
    this.assertApiKey(auth);
    const resource = obj(body);
    if (!resource)
      throw new BadRequestException({ code: 'INVALID_BODY', message: '請送出 FHIR JSON' });
    const input = this.parseObservation(resource);
    const key = identifierKey(resource.identifier);
    let conditional: string | undefined;
    if (ifNoneExist !== undefined) {
      const m = /^identifier=(.+)$/.exec(ifNoneExist.trim());
      if (!m) throw invalid('If-None-Exist 只支援 identifier=system|value');
      try {
        conditional = decodeURIComponent(m[1]!);
      } catch {
        throw invalid('If-None-Exist 的網址編碼不正確');
      }
      if (!/^[^|]+\|.+$/.test(conditional) || conditional.length > MAX_IDENTIFIER)
        throw invalid('If-None-Exist 只支援 identifier=system|value');
      if (key && conditional !== key) throw invalid('If-None-Exist 與資源的 identifier 不一致');
    }
    const hisIdentifier = key ?? conditional;
    const clinic = await this.clinic(auth);
    const chartSystem = clinicIdentifierSystem(clinic.slug, 'chart-no');

    const existing = async () =>
      hisIdentifier
        ? this.prisma.tenant(auth.clinicId, (tx) =>
            tx.observation.findFirst({ where: { hisIdentifier, deletedAt: null } }),
          )
        : null;

    const found = await existing();
    if (found) {
      if (conditional) return { created: false, resource: toFhirObservation(found) };
      throw new ConflictException({
        code: 'DUPLICATE_IDENTIFIER',
        message: '這個 identifier 已經寫入過；重送時請加上 If-None-Exist 標頭',
      });
    }
    try {
      const row = await this.prisma.tenant(auth.clinicId, async (tx) => {
        const patientId = await this.resolvePatient(tx, resource.subject, chartSystem);
        const o = await tx.observation.create({
          data: {
            patientId,
            type: input.type,
            value: input.value,
            value2: input.type === 'BLOOD_PRESSURE' ? (input.value2 ?? null) : null,
            observedAt: input.observedAt,
            note: input.note ?? null,
            source: 'HIS',
            recordedById: null,
            hisIdentifier: hisIdentifier ?? null,
          },
        });
        await this.audit.log(tx, auth, meta, 'fhir.create', {
          resourceType: 'Observation',
          resourceId: o.id,
          patientId,
          metadata: { interaction: 'create', type: input.type, conditional: !!conditional },
        });
        return o;
      });
      return { created: true, resource: toFhirObservation(row) };
    } catch (err) {
      // 同時送出兩次：唯一索引擋下第二筆
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const again = await existing();
        if (again && conditional) return { created: false, resource: toFhirObservation(again) };
        throw new ConflictException({
          code: 'DUPLICATE_IDENTIFIER',
          message: '這個 identifier 已經寫入過',
        });
      }
      throw err;
    }
  }

  /**
   * PUT /Encounter/{id}：只接受 status（finished、cancelled）與 HIS 就診序號；
   * 其他欄位以養本簿為準、忽略。帶 If-Match 時版本不符回 412。
   */
  async updateEncounter(
    auth: AuthContext,
    meta: RequestMeta,
    id: string,
    body: unknown,
    ifMatch: string | undefined,
  ): Promise<FhirResource> {
    this.assertApiKey(auth);
    const resource = obj(body);
    if (!resource)
      throw new BadRequestException({ code: 'INVALID_BODY', message: '請送出 FHIR JSON' });
    if (resource.resourceType !== 'Encounter') throw invalid('resourceType 必須是 Encounter');
    if (resource.id !== id) throw invalid('資源的 id 必須與網址相同');
    if (!UUID.test(id))
      throw new NotFoundException({ code: 'NOT_FOUND', message: `找不到 Encounter/${id}` });
    const clinic = await this.clinic(auth);
    const visitNoSystem = clinicIdentifierSystem(clinic.slug, 'his-visit-no');
    const status = str(resource.status);
    const visitNo = arr(resource.identifier)
      .map(obj)
      .find((i) => i?.system === visitNoSystem)?.value;
    if (
      visitNo !== undefined &&
      (typeof visitNo !== 'string' || !visitNo.trim() || visitNo.length > 50)
    )
      throw invalid('HIS 就診序號必須是 1–50 字元的文字');
    const etag = parseEtag(ifMatch);

    return this.prisma.tenant(auth.clinicId, async (tx) => {
      if (!(await lockRow(tx, 'visit', id)))
        throw new NotFoundException({ code: 'NOT_FOUND', message: `找不到 Encounter/${id}` });
      const v = await tx.visit.findUniqueOrThrow({ where: { id } });
      if (etag !== undefined && etag !== encounterVersion(v.updatedAt))
        throw new HttpException(
          {
            code: 'VERSION_CONFLICT',
            message: '就診資料已被其他人修改，請重新讀取最新版本後再送出',
          },
          HttpStatus.PRECONDITION_FAILED,
        );
      const subject = str(obj(resource.subject)?.reference);
      if (subject && subject !== `Patient/${v.patientId}`)
        throw invalid('subject 與這筆就診的病患不同');

      const data: Prisma.VisitUpdateInput = {};
      const changed: string[] = [];
      if (visitNo !== undefined && visitNo !== v.hisVisitNo) {
        if (v.hisVisitNo)
          throw new ConflictException({
            code: 'HIS_VISIT_NO_CONFLICT',
            message: `這筆就診已對應 HIS 就診序號 ${v.hisVisitNo}，不能改成其他序號`,
          });
        data.hisVisitNo = visitNo;
        changed.push('identifier');
      }

      let to: VisitStatus | undefined;
      const current = toFhirEncounter({ ...v, doctor: null }, [], clinic).status;
      if (status && status !== current) {
        to = STATUS_OF[status];
        if (!to) throw invalid('status 只能回寫為 finished（完成）或 cancelled（取消）');
        const allowed = to === 'COMPLETED' ? FINISH_FROM : CANCEL_FROM;
        if (!allowed.includes(v.status))
          throw new ConflictException({
            code: 'INVALID_TRANSITION',
            message: `這筆就診目前是「${VISIT_STATUS_LABELS[v.status]}」，不能由 HIS 改為「${VISIT_STATUS_LABELS[to]}」`,
          });
        if (
          to === 'CANCELLED' &&
          (await tx.visitService.count({ where: { visitId: id, removedAt: null } }))
        )
          throw new ConflictException({
            code: 'HAS_SERVICES',
            message: '已登記服務項目，請先在養本簿移除再取消',
          });
        const now = new Date();
        Object.assign(data, {
          status: to,
          statusChangedAt: now,
          completedAt: to === 'COMPLETED' ? now : undefined,
          events: {
            create: { fromStatus: v.status, toStatus: to, actorId: auth.staffId, note: 'HIS 回寫' },
          },
        });
        changed.push('status');
      }

      if (changed.length) await tx.visit.update({ where: { id }, data });
      const followUpTaskId =
        to === 'COMPLETED' ? await createAfterVisitTask(tx, v, auth.staffId) : null;
      if (changed.length)
        await this.audit.log(tx, auth, meta, 'fhir.update', {
          resourceType: 'Encounter',
          resourceId: id,
          patientId: v.patientId,
          metadata: {
            interaction: 'update',
            changed,
            ...(to ? { from: v.status, to } : {}),
            ...(followUpTaskId ? { followUpTaskId } : {}),
          },
        });
      const full = await tx.visit.findUniqueOrThrow({
        where: { id },
        include: {
          doctor: { select: { id: true, name: true } },
          services: { where: { removedAt: null }, select: { serviceId: true } },
        },
      });
      const services = await tx.service.findMany({
        where: { id: { in: full.services.map((x) => x.serviceId) } },
        select: { id: true, name: true },
      });
      const names = new Map(services.map((x) => [x.id, x.name]));
      return toFhirEncounter(
        full,
        full.services.map((x) => names.get(x.serviceId) ?? '服務'),
        clinic,
      );
    });
  }
}
