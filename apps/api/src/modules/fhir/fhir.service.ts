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
  TWCORE_PROFILES,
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
  _count?: string;
  _offset?: string;
}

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
    };
    return {
      resourceType: 'CapabilityStatement',
      status: 'active',
      date: new Date().toISOString().slice(0, 10),
      kind: 'instance',
      software: { name: '養本簿 CRM' },
      implementation: { description: '養本簿 FHIR 唯讀 API', url: baseUrl },
      fhirVersion: FHIR_VERSION,
      format: ['json'],
      implementationGuide: [
        'https://twcore.mohw.gov.tw/ig/twcore/ImplementationGuide/tw.gov.mohw.twcore',
      ],
      rest: [
        {
          mode: 'server',
          security: {
            description:
              '以診所管理者建立的 API 金鑰呼叫：Authorization: Bearer ybk_...（唯讀，不含完整身分證字號）',
          },
          resource: (Object.keys(FHIR_RESOURCES) as FhirResourceType[]).map((type) => ({
            type,
            supportedProfile: PROFILE_OF[type] ? [PROFILE_OF[type]] : undefined,
            interaction: [{ code: 'read' }, { code: 'search-type' }],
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
  ): Promise<FhirResource> {
    const t = this.assertType(auth, type);
    if (!UUID.test(id)) throw notFound(t, id);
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
          const p = await tx.patient.findFirst({ where: { id, deletedAt: null } });
          if (p) {
            resource = toFhirPatient(p, clinic, this.patientView(auth, null));
            patientId = p.id;
          }
          break;
        }
        default: {
          const [r] = await this.load(tx, clinic, t, { id });
          resource = r ?? null;
          patientId = refId(resource?.subject);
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
        patientId = parsePatientParam(params.patient);
        const exists = await tx.patient.findFirst({
          where: { id: patientId, deletedAt: null },
          select: { id: true },
        });
        const all = exists ? await this.load(tx, clinic, t, { patientId, code: params.code }) : [];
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
    if (!UUID.test(id)) throw notFound('Patient', id);
    const clinic = await this.clinic(auth);
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const p = await tx.patient.findFirst({ where: { id, deletedAt: null } });
      if (!p) throw notFound('Patient', id);
      const view = this.patientView(auth, p.nationalIdEnc);
      const { resources, types } = await this.collect(tx, auth, clinic, [p.id]);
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
  ): Promise<{ resources: FhirResource[]; types: string[] }> {
    const types = PATIENT_SCOPED.filter((t) => auth.permissions.has(FHIR_RESOURCES[t]));
    const resources: FhirResource[] = [];
    for (const t of types) {
      resources.push(...(await this.load(tx, clinic, t, { patientIds })));
    }
    const practitionerIds = resources.flatMap((r) => [...collectRefs(r, 'Practitioner')]);
    return {
      resources: [
        toFhirOrganization(clinic),
        ...(await this.practitioners(practitionerIds, clinic.id)),
        ...resources,
      ],
      types: ['Organization', 'Practitioner', ...types],
    };
  }

  private async load(
    tx: TenantTx,
    clinic: Clinic,
    type: PatientScopedType,
    filter: { id?: string; patientId?: string; patientIds?: string[]; code?: string },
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
          toFhirQuestionnaireResponse(r, JSON.parse(decryptField(r.answersEnc)) as Answers, clinic),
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
