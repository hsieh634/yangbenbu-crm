import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { type Clinic, type Prisma, type TenantTx, decryptField, hashField } from '@yangbenbu/db';
import {
  type Answers,
  FHIR_SYSTEMS,
  FHIR_VERSION,
  type FhirBundle,
  type FhirResource,
  OBSERVATION_TYPES,
  type ObservationType,
  type Permission,
  type Question,
  TWCORE_PROFILES,
  TWCORE_QUESTIONNAIRE_URL_EXT,
  clinicIdentifierSystem,
  isValidTaiwanId,
  normalizeTaiwanId,
} from '@yangbenbu/shared';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  prune,
  toFhirAppointment,
  toFhirEncounter,
  toFhirMedicationDispense,
  toFhirObservation,
  toFhirOrganization,
  toFhirPatient,
  toFhirPractitioner,
  questionnaireCanonical,
  toFhirQuestionnaire,
  toFhirQuestionnaireResponse,
} from './fhir.mappers';

/** 支援的資源與所需權限（null：登入或持有金鑰即可） */
export const FHIR_RESOURCES = {
  Patient: 'patient:read',
  Encounter: 'visit:read',
  Observation: 'health:read',
  QuestionnaireResponse: 'health:read',
  Appointment: 'appointment:read',
  MedicationDispense: 'medication:read',
  Organization: null,
  Practitioner: null,
  // 問卷題目是診所的設定，不含病患資料
  Questionnaire: null,
} as const satisfies Record<string, Permission | null>;
export type FhirResourceType = keyof typeof FHIR_RESOURCES;
const PATIENT_SCOPED = [
  'Encounter',
  'Observation',
  'QuestionnaireResponse',
  'Appointment',
  'MedicationDispense',
] as const;
type PatientScopedType = (typeof PATIENT_SCOPED)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Questionnaire 的 ID：<範本 ID>-v<版本> */
const QUESTIONNAIRE_ID =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-v([1-9]\d{0,5})$/i;
const LOINC_TO_TYPE = new Map(
  (Object.entries(OBSERVATION_TYPES) as [ObservationType, { loinc: string }][]).map(([t, s]) => [
    s.loinc,
    t,
  ]),
);

export interface SearchParams {
  patient?: string;
  identifier?: string;
  code?: string;
  /** Questionnaire：canonical，可加 |版本 */
  url?: string;
  _count?: string;
  _offset?: string;
}

/** SMART App 的病患範圍（patient compartment）：只能存取授權的病患本人 */
const inCompartment = (auth: AuthContext, patientId: string | undefined) =>
  !auth.smart || patientId === auth.smart.patientId;

const notFound = (type: string, id: string) =>
  new NotFoundException({ code: 'NOT_FOUND', message: `找不到 ${type}/${id}` });

/**
 * FHIR R4 唯讀 API（臺灣核心實作指引 profile）。
 * - 所有查詢在租戶交易內執行（RLS），別家診所的資料一律 404
 * - 每次存取都寫入稽核紀錄（以 API 金鑰存取時標示金鑰名稱）
 */
@Injectable()
export class FhirService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  capabilityStatement(baseUrl: string): FhirResource {
    const searchParams: Record<string, { name: string; type: string }[]> = {
      Patient: [
        { name: 'identifier', type: 'token' },
        { name: '_count', type: 'number' },
      ],
      Observation: [
        { name: 'patient', type: 'reference' },
        { name: 'code', type: 'token' },
      ],
      Questionnaire: [{ name: 'url', type: 'uri' }],
    };
    return {
      resourceType: 'CapabilityStatement',
      status: 'active',
      date: new Date().toISOString().slice(0, 10),
      kind: 'instance',
      software: { name: '養本簿 CRM' },
      implementation: {
        description: '養本簿 FHIR API（讀取；HIS 可回寫健康數據與就診狀態）',
        url: baseUrl,
      },
      fhirVersion: FHIR_VERSION,
      instantiates: ['http://hl7.org/fhir/uv/bulkdata/CapabilityStatement/bulk-data'],
      format: ['json'],
      implementationGuide: [
        'https://twcore.mohw.gov.tw/ig/twcore/ImplementationGuide/tw.gov.mohw.twcore',
      ],
      rest: [
        {
          mode: 'server',
          security: {
            cors: true,
            service: [
              {
                coding: [
                  {
                    system: 'http://terminology.hl7.org/CodeSystem/restful-security-service',
                    code: 'SMART-on-FHIR',
                  },
                ],
              },
            ],
            extension: [
              {
                url: 'http://fhir-registry.smarthealthit.org/StructureDefinition/oauth-uris',
                extension: [
                  {
                    url: 'authorize',
                    valueUri: `${baseUrl.replace(/\/fhir$/, '')}/smart/authorize`,
                  },
                  { url: 'token', valueUri: `${baseUrl.replace(/\/fhir$/, '')}/smart/token` },
                  { url: 'revoke', valueUri: `${baseUrl.replace(/\/fhir$/, '')}/smart/revoke` },
                ],
              },
            ],
            description:
              '1. 診所管理者建立的 API 金鑰：Authorization: Bearer ybk_...（唯讀，不含完整身分證字號）。' +
              '2. HIS 回寫：具「HIS 回寫」範圍的金鑰可新增 Observation（If-None-Exist 防重複）、更新 Encounter 的狀態與 HIS 就診序號（If-Match 版本比對）。' +
              '3. SMART on FHIR：病患在 LINE 病患端授權的 App，只能讀取病患本人的資料（探索文件：.well-known/smart-configuration）',
          },
          operation: [
            {
              name: 'export',
              definition: 'http://hl7.org/fhir/uv/bulkdata/OperationDefinition/export',
            },
          ],
          resource: (Object.keys(FHIR_RESOURCES) as FhirResourceType[]).map((type) => ({
            type,
            supportedProfile: PROFILE_OF[type] ? [PROFILE_OF[type]] : undefined,
            interaction: [
              { code: 'read' },
              { code: 'search-type' },
              // HIS 回寫：新增健康數據、更新就診狀態與 HIS 就診序號
              ...(type === 'Observation' ? [{ code: 'create' }] : []),
              ...(type === 'Encounter' ? [{ code: 'update' }] : []),
            ],
            conditionalCreate: type === 'Observation' ? true : undefined,
            versioning: type === 'Encounter' ? 'versioned-update' : undefined,
            searchParam:
              searchParams[type] ??
              ((PATIENT_SCOPED as readonly string[]).includes(type)
                ? [{ name: 'patient', type: 'reference' }]
                : undefined),
            operation:
              type === 'Patient'
                ? [
                    {
                      name: 'everything',
                      definition: 'http://hl7.org/fhir/OperationDefinition/Patient-everything',
                    },
                  ]
                : undefined,
          })),
        },
      ],
    };
  }

  // ── 讀取單筆 ──────────────────────────────────────────────────────
  async read(
    auth: AuthContext,
    meta: RequestMeta,
    type: string,
    id: string,
    baseUrl: string,
  ): Promise<FhirResource> {
    const t = this.assertType(auth, type);
    if (!(t === 'Questionnaire' ? QUESTIONNAIRE_ID : UUID).test(id)) throw notFound(t, id);
    const clinic = await this.clinic(auth);
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      let resource: FhirResource | null = null;
      let patientId: string | undefined;
      switch (t) {
        case 'Organization':
          resource = id === clinic.id ? toFhirOrganization(clinic) : null;
          break;
        case 'Practitioner': {
          const [s] = await this.practitioners([id], auth.clinicId);
          resource = s ?? null;
          break;
        }
        case 'Patient': {
          if (!inCompartment(auth, id)) break;
          const p = await tx.patient.findFirst({ where: { id, deletedAt: null } });
          if (p) {
            resource = toFhirPatient(p, clinic, this.patientView(auth, null));
            patientId = p.id;
          }
          break;
        }
        case 'Questionnaire': {
          const [, templateId, version] = QUESTIONNAIRE_ID.exec(id)!;
          [resource = null] = await this.questionnaires(tx, clinic, [
            { templateId: templateId!, version: Number(version) },
          ]);
          break;
        }
        default: {
          const [r] = await this.load(tx, clinic, t, { id }, baseUrl);
          resource = r ?? null;
          patientId = refId(resource?.subject);
          if (!inCompartment(auth, patientId)) resource = null;
        }
      }
      if (!resource) throw notFound(t, id);
      await this.audit.log(tx, auth, meta, 'fhir.read', {
        resourceType: t,
        resourceId: id,
        patientId,
        metadata: { interaction: 'read' },
      });
      return prune(resource);
    });
  }

  // ── 搜尋 ──────────────────────────────────────────────────────────
  async search(
    auth: AuthContext,
    meta: RequestMeta,
    type: string,
    params: SearchParams,
    baseUrl: string,
  ): Promise<FhirBundle> {
    const t = this.assertType(auth, type);
    const clinic = await this.clinic(auth);
    const count = clampInt(params._count, 50, 1, 200);
    const offset = clampInt(params._offset, 0, 0, 1_000_000);

    return this.prisma.tenant(auth.clinicId, async (tx) => {
      let resources: FhirResource[] = [];
      let total: number;
      let patientId: string | undefined;

      if (t === 'Patient') {
        const where: Prisma.PatientWhereInput = {
          deletedAt: null,
          ...this.identifierWhere(clinic, params.identifier),
          // SMART App 只能看到授權的病患本人
          ...(auth.smart ? { id: auth.smart.patientId } : {}),
        };
        const [n, rows] = await Promise.all([
          tx.patient.count({ where }),
          tx.patient.findMany({ where, orderBy: { chartNo: 'asc' }, skip: offset, take: count }),
        ]);
        total = n;
        resources = rows.map((p) => toFhirPatient(p, clinic, this.patientView(auth, null)));
        if (rows.length === 1) patientId = rows[0]!.id;
      } else if (t === 'Organization') {
        resources = [toFhirOrganization(clinic)];
        total = 1;
      } else if (t === 'Questionnaire') {
        const all = await this.searchQuestionnaires(tx, clinic, params.url);
        total = all.length;
        resources = all.slice(offset, offset + count);
      } else if (t === 'Practitioner') {
        const doctors = await this.prisma.clinicMembership.findMany({
          where: { clinicId: clinic.id, role: 'DOCTOR', isActive: true },
          select: { staffId: true },
        });
        resources = await this.practitioners(
          doctors.map((d) => d.staffId),
          clinic.id,
        );
        total = resources.length;
      } else {
        // SMART App 未指定病患時預設為授權的病患本人；指定其他病患時查無結果
        patientId =
          auth.smart && !params.patient ? auth.smart.patientId : parsePatientParam(params.patient);
        const exists =
          inCompartment(auth, patientId) &&
          (await tx.patient.findFirst({
            where: { id: patientId, deletedAt: null },
            select: { id: true },
          }));
        const all = exists
          ? await this.load(tx, clinic, t, { patientId, code: params.code }, baseUrl)
          : [];
        total = all.length;
        resources = all.slice(offset, offset + count);
      }

      await this.audit.log(tx, auth, meta, 'fhir.search', {
        resourceType: t,
        patientId,
        metadata: {
          interaction: 'search',
          params: { ...params } as Prisma.InputJsonObject,
          total,
        },
      });
      return bundle('searchset', baseUrl, resources, total);
    });
  }

  // ── Patient/$everything：單一病患的所有資料（依權限過濾資源類型） ──
  async everything(
    auth: AuthContext,
    meta: RequestMeta,
    id: string,
    baseUrl: string,
  ): Promise<FhirBundle> {
    this.assertType(auth, 'Patient');
    if (!UUID.test(id) || !inCompartment(auth, id)) throw notFound('Patient', id);
    const clinic = await this.clinic(auth);
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const p = await tx.patient.findFirst({ where: { id, deletedAt: null } });
      if (!p) throw notFound('Patient', id);
      const view = this.patientView(auth, p.nationalIdEnc);
      const { resources, types } = await this.collect(tx, auth, clinic, [p.id], baseUrl);
      await this.audit.log(tx, auth, meta, 'fhir.everything', {
        resourceType: 'Patient',
        resourceId: p.id,
        patientId: p.id,
        metadata: {
          interaction: 'everything',
          types,
          total: resources.length + 1,
          ...(view.nationalId ? { nationalIdIncluded: true } : {}),
        },
      });
      return bundle(
        'searchset',
        baseUrl,
        [toFhirPatient(p, clinic, view), ...resources],
        undefined,
        1,
      );
    });
  }

  // ── 全診所匯出（data:export）：資料可攜，換系統或備份用 ─────────────
  async exportAll(auth: AuthContext, meta: RequestMeta, baseUrl: string): Promise<FhirBundle> {
    const clinic = await this.clinic(auth);
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const patients = await tx.patient.findMany({
        where: { deletedAt: null },
        orderBy: { chartNo: 'asc' },
      });
      const { resources, types } = await this.collect(
        tx,
        auth,
        clinic,
        patients.map((p) => p.id),
        baseUrl,
      );
      const patientResources = patients.map((p) =>
        toFhirPatient(p, clinic, this.patientView(auth, p.nationalIdEnc)),
      );
      await this.audit.log(tx, auth, meta, 'fhir.export', {
        resourceType: 'Bundle',
        metadata: {
          patients: patients.length,
          types,
          total: resources.length + patients.length,
          nationalIdIncluded: auth.permissions.has('patient:read_national_id'),
        },
      });
      return bundle('collection', baseUrl, [...patientResources, ...resources]);
    });
  }

  /**
   * Bulk Data 匯出用：依權限收集全診所的資源（不寫稽核，由呼叫端在申請與下載時記錄）。
   * 欄位範圍與全診所匯出相同：具 patient:read_national_id 時才輸出完整身分證字號。
   */
  async bulkResources(auth: AuthContext, baseUrl: string): Promise<FhirResource[]> {
    const clinic = await this.clinic(auth);
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const patients = auth.permissions.has('patient:read')
        ? await tx.patient.findMany({ where: { deletedAt: null }, orderBy: { chartNo: 'asc' } })
        : [];
      const { resources } = await this.collect(
        tx,
        auth,
        clinic,
        patients.map((p) => p.id),
        baseUrl,
      );
      return [
        ...patients.map((p) => toFhirPatient(p, clinic, this.patientView(auth, p.nationalIdEnc))),
        ...resources,
      ];
    });
  }

  /** 可以匯出的資源類型（依權限） */
  exportableTypes(auth: AuthContext): FhirResourceType[] {
    return (Object.keys(FHIR_RESOURCES) as FhirResourceType[]).filter((t) => {
      const required = FHIR_RESOURCES[t];
      return !required || auth.permissions.has(required);
    });
  }

  // ── 內部 ──────────────────────────────────────────────────────────
  private assertType(auth: AuthContext, type: string): FhirResourceType {
    if (!(type in FHIR_RESOURCES))
      throw new NotFoundException({
        code: 'UNSUPPORTED_RESOURCE',
        message: `不支援的資源類型：${type}`,
      });
    const t = type as FhirResourceType;
    const required = FHIR_RESOURCES[t];
    if (required && !auth.permissions.has(required))
      throw new ForbiddenException({ code: 'FORBIDDEN', message: `沒有讀取 ${t} 的權限` });
    return t;
  }

  private clinic(auth: AuthContext): Promise<Clinic> {
    return this.prisma.clinic.findUniqueOrThrow({ where: { id: auth.clinicId } });
  }

  /**
   * 病患資源的欄位範圍。完整身分證字號只在匯出類操作（$everything、全診所匯出）
   * 且具備 patient:read_national_id 時才輸出，與畫面上「點擊顯示」同樣留下稽核；
   * 一般讀取與搜尋不輸出（可用 identifier 以身分證字號搜尋，比對雜湊不解密）。
   */
  private patientView(auth: AuthContext, nationalIdEnc: string | null) {
    return {
      contact: auth.permissions.has('patient:read_contact'),
      nationalId:
        nationalIdEnc && auth.permissions.has('patient:read_national_id')
          ? decryptField(nationalIdEnc)
          : null,
    };
  }

  /** identifier=[system|]value：病歷號或身分證字號（以雜湊比對，不解密） */
  private identifierWhere(clinic: Clinic, identifier?: string): Prisma.PatientWhereInput {
    if (!identifier) return {};
    const [system, value] = identifier.includes('|')
      ? (identifier.split('|', 2) as [string, string])
      : ['', identifier];
    if (!value)
      throw new BadRequestException({ code: 'INVALID_PARAM', message: 'identifier 缺少值' });
    const chartSystem = clinicIdentifierSystem(clinic.slug, 'chart-no');
    if (system === FHIR_SYSTEMS.moi || (!system && isValidTaiwanId(value))) {
      return { nationalIdHash: hashField(normalizeTaiwanId(value)) };
    }
    if (system && system !== chartSystem) return { id: { in: [] } };
    return { chartNo: value };
  }

  private async practitioners(ids: string[], clinicId: string): Promise<FhirResource[]> {
    const unique = [...new Set(ids)].filter((id) => UUID.test(id));
    if (unique.length === 0) return [];
    const staff = await this.prisma.staff.findMany({
      where: { id: { in: unique }, memberships: { some: { clinicId } } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return staff.map(toFhirPractitioner);
  }

  /** 依權限收集多位病患的所有資源，另附上被參照的醫師與診所 */
  private async collect(
    tx: TenantTx,
    auth: AuthContext,
    clinic: Clinic,
    patientIds: string[],
    baseUrl: string,
  ): Promise<{ resources: FhirResource[]; types: string[] }> {
    const types = PATIENT_SCOPED.filter((t) => auth.permissions.has(FHIR_RESOURCES[t]));
    const resources: FhirResource[] = [];
    for (const t of types) {
      resources.push(...(await this.load(tx, clinic, t, { patientIds }, baseUrl)));
    }
    const practitionerIds = resources.flatMap((r) => [...collectRefs(r, 'Practitioner')]);
    // 問卷作答所對應的問卷定義（依作答當時的版本）
    const versions = new Map<string, { templateId: string; version: number }>();
    for (const r of resources) {
      if (r.resourceType !== 'QuestionnaireResponse') continue;
      const uri = (r.extension as { url: string; valueUri?: string }[] | undefined)?.find(
        (e) => e.url === TWCORE_QUESTIONNAIRE_URL_EXT,
      )?.valueUri;
      const m = uri && QUESTIONNAIRE_ID.exec(uri.slice(uri.lastIndexOf('/') + 1));
      if (m) versions.set(m[0], { templateId: m[1]!, version: Number(m[2]) });
    }
    const questionnaires = await this.questionnaires(tx, clinic, [...versions.values()]);
    return {
      resources: [
        toFhirOrganization(clinic),
        ...(await this.practitioners(practitionerIds, clinic.id)),
        ...questionnaires,
        ...resources,
      ],
      types: [
        'Organization',
        'Practitioner',
        ...(questionnaires.length ? ['Questionnaire'] : []),
        ...types,
      ],
    };
  }

  /**
   * 取得指定版本的問卷定義。目前版本取自範本；舊版本取自作答時保存的題目快照，
   * 所以範本改版後，舊的作答仍能對應到當時的題目。
   */
  private async questionnaires(
    tx: TenantTx,
    clinic: Clinic,
    wanted: { templateId: string; version: number }[],
  ): Promise<FhirResource[]> {
    if (wanted.length === 0) return [];
    const templates = await tx.questionnaireTemplate.findMany({
      where: { id: { in: [...new Set(wanted.map((w) => w.templateId))] } },
    });
    const byId = new Map(templates.map((t) => [t.id, t]));
    const out: FhirResource[] = [];
    for (const w of wanted) {
      const t = byId.get(w.templateId);
      if (!t || w.version > t.version) continue;
      let questions: Question[] | undefined;
      if (w.version === t.version) {
        questions = (t.definition as { questions: Question[] }).questions;
      } else {
        const snap = await tx.questionnaireResponse.findFirst({
          where: { templateId: t.id, templateVersion: w.version },
          select: { definitionSnapshot: true },
        });
        questions = (snap?.definitionSnapshot as { questions?: Question[] } | null)?.questions;
      }
      if (!questions) continue;
      out.push(
        toFhirQuestionnaire(
          {
            templateId: t.id,
            code: t.code,
            name: t.name,
            description: t.description,
            version: w.version,
            current: w.version === t.version,
            isActive: t.isActive,
            questions,
            updatedAt: t.updatedAt,
          },
          clinic,
        ),
      );
    }
    return out;
  }

  /** Questionnaire 搜尋：不帶條件列出所有範本的目前版本；url=<canonical>[|版本] */
  private async searchQuestionnaires(
    tx: TenantTx,
    clinic: Clinic,
    url?: string,
  ): Promise<FhirResource[]> {
    let code: string | undefined;
    let version: number | undefined;
    if (url) {
      const [canonical, v] = url.split('|', 2) as [string, string | undefined];
      const prefix = questionnaireCanonical(clinic, '');
      if (!canonical.startsWith(prefix) || canonical.length === prefix.length) return [];
      code = canonical.slice(prefix.length);
      if (v !== undefined) {
        version = Number.parseInt(v, 10);
        if (!Number.isInteger(version) || version < 1 || String(version) !== v) return [];
      }
    }
    const templates = await tx.questionnaireTemplate.findMany({
      where: { code },
      orderBy: { code: 'asc' },
      select: { id: true, version: true },
    });
    return this.questionnaires(
      tx,
      clinic,
      templates.map((t) => ({ templateId: t.id, version: version ?? t.version })),
    );
  }

  private async load(
    tx: TenantTx,
    clinic: Clinic,
    type: PatientScopedType,
    filter: { id?: string; patientId?: string; patientIds?: string[]; code?: string },
    baseUrl: string,
  ): Promise<FhirResource[]> {
    const patientId = filter.patientIds
      ? { in: filter.patientIds }
      : filter.patientId
        ? filter.patientId
        : undefined;
    // 單筆讀取也要確認病患未被刪除
    const patient = { deletedAt: null };

    switch (type) {
      case 'Encounter': {
        const rows = await tx.visit.findMany({
          where: { id: filter.id, patientId, patient },
          include: { doctor: { select: { id: true, name: true } }, services: true },
          orderBy: { checkedInAt: 'desc' },
        });
        const names = await this.serviceNames(
          tx,
          rows.flatMap((v) => v.services.filter((s) => !s.removedAt).map((s) => s.serviceId)),
        );
        return rows.map((v) =>
          toFhirEncounter(
            v,
            v.services.filter((s) => !s.removedAt).map((s) => names.get(s.serviceId) ?? '服務'),
            clinic,
          ),
        );
      }
      case 'Observation': {
        let obsType: ObservationType | undefined;
        if (filter.code) {
          const code = filter.code.includes('|') ? filter.code.split('|')[1]! : filter.code;
          obsType = LOINC_TO_TYPE.get(code);
          if (!obsType) return [];
        }
        const rows = await tx.observation.findMany({
          where: { id: filter.id, patientId, type: obsType, deletedAt: null, patient },
          orderBy: { observedAt: 'desc' },
        });
        return rows.map(toFhirObservation);
      }
      case 'QuestionnaireResponse': {
        const rows = await tx.questionnaireResponse.findMany({
          where: { id: filter.id, patientId, patient },
          include: { template: { select: { code: true, name: true } } },
          orderBy: { submittedAt: 'desc' },
        });
        return rows.map((r) =>
          toFhirQuestionnaireResponse(
            r,
            JSON.parse(decryptField(r.answersEnc)) as Answers,
            clinic,
            baseUrl,
          ),
        );
      }
      case 'Appointment': {
        const rows = await tx.appointment.findMany({
          where: { id: filter.id, patientId, patient },
          include: {
            doctor: { select: { id: true, name: true } },
            visit: { select: { status: true } },
          },
          orderBy: { startAt: 'desc' },
        });
        const names = await this.serviceNames(
          tx,
          rows.map((a) => a.serviceId).filter((v): v is string => !!v),
        );
        return rows.map((a) =>
          toFhirAppointment(a, a.serviceId ? (names.get(a.serviceId) ?? null) : null),
        );
      }
      case 'MedicationDispense': {
        const rows = await tx.medicationDispense.findMany({
          where: { id: filter.id, patientId, patient },
          orderBy: { dispensedOn: 'desc' },
        });
        return rows.map((m) => toFhirMedicationDispense(m, clinic));
      }
    }
  }

  private async serviceNames(tx: TenantTx, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await tx.service.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((s) => [s.id, s.name]));
  }
}

const PROFILE_OF: Partial<Record<FhirResourceType, string>> = {
  Patient: TWCORE_PROFILES.Patient,
  Organization: TWCORE_PROFILES.Organization,
  Practitioner: TWCORE_PROFILES.Practitioner,
  Encounter: TWCORE_PROFILES.Encounter,
  Observation: TWCORE_PROFILES.VitalSigns,
  QuestionnaireResponse: TWCORE_PROFILES.QuestionnaireResponse,
  MedicationDispense: TWCORE_PROFILES.MedicationDispense,
};

function bundle(
  type: 'searchset' | 'collection',
  baseUrl: string,
  resources: FhirResource[],
  total?: number,
  matches = Infinity,
): FhirBundle {
  return prune({
    resourceType: 'Bundle',
    meta: type === 'collection' ? { profile: [TWCORE_PROFILES.Bundle] } : undefined,
    type,
    timestamp: new Date().toISOString(),
    total: type === 'searchset' ? (total ?? resources.length) : undefined,
    entry: resources.map((r, i) => ({
      fullUrl: `${baseUrl}/${r.resourceType}/${r.id}`,
      resource: r,
      search: type === 'searchset' ? { mode: i < matches ? 'match' : 'include' } : undefined,
    })),
  } as FhirBundle);
}

function refId(reference: unknown): string | undefined {
  const r = (reference as { reference?: string } | undefined)?.reference;
  return r?.startsWith('Patient/') ? r.slice('Patient/'.length) : undefined;
}

function collectRefs(value: unknown, type: string, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => collectRefs(v, type, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'reference' && typeof v === 'string' && v.startsWith(`${type}/`))
        out.add(v.slice(type.length + 1));
      else collectRefs(v, type, out);
    }
  }
  return out;
}

function parsePatientParam(value?: string): string {
  const id = value?.startsWith('Patient/') ? value.slice(8) : value;
  if (!id || !UUID.test(id))
    throw new BadRequestException({
      code: 'INVALID_PARAM',
      message: '請以 patient=<病患 ID> 指定病患',
    });
  return id;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw === undefined ? fallback : Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
