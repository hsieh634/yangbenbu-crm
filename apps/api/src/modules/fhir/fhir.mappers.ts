import type {
  Appointment,
  Clinic,
  MedicationDispense,
  Observation,
  Patient,
  QuestionnaireResponse,
  Staff,
  Visit,
} from '@yangbenbu/db';
import {
  type Answers,
  FHIR_SYSTEMS,
  type FhirResource,
  LOINC_DIASTOLIC,
  LOINC_SYSTOLIC,
  OBSERVATION_FHIR,
  OBSERVATION_TYPES,
  type Question,
  TWCORE_PROFILES,
  TWCORE_QUESTIONNAIRE_URL_EXT,
  clinicIdentifierSystem,
} from '@yangbenbu/shared';

/**
 * 內部資料 → FHIR R4 資源（依臺灣核心實作指引 TW Core IG v1.0.0 的 profile）。
 * 只輸出呼叫者有權限看到的欄位；醫師欄位（主訴、證型、醫囑）屬於正式病歷，
 * 以 HIS 為準，不從 CRM 輸出。
 */

const ref = (type: string, id: string, display?: string | null) =>
  display ? { reference: `${type}/${id}`, display } : { reference: `${type}/${id}` };
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export interface PatientView {
  /** 是否輸出 Email、地址、緊急聯絡人 */
  contact: boolean;
  /** 已解密的完整身分證字號（只有具備 patient:read_national_id 才會傳入） */
  nationalId?: string | null;
}

export function toFhirPatient(p: Patient, clinic: Clinic, view: PatientView): FhirResource {
  const identifier: unknown[] = [
    {
      use: 'official',
      type: {
        coding: [{ system: FHIR_SYSTEMS.identifierType, code: 'MR' }],
        text: '病歷號',
      },
      system: clinicIdentifierSystem(clinic.slug, 'chart-no'),
      value: p.chartNo,
    },
  ];
  if (view.nationalId) {
    identifier.push({
      use: 'official',
      type: {
        coding: [{ system: FHIR_SYSTEMS.identifierType, code: 'NNxxx' }],
        text: '身分證字號',
      },
      system: FHIR_SYSTEMS.moi,
      value: view.nationalId,
    });
  }
  const telecom: unknown[] = [{ system: 'phone', value: p.phone, use: 'mobile' }];
  if (view.contact && p.email) telecom.push({ system: 'email', value: p.email });

  return {
    resourceType: 'Patient',
    id: p.id,
    meta: { profile: [TWCORE_PROFILES.Patient], lastUpdated: p.updatedAt.toISOString() },
    identifier,
    active: true,
    name: [{ use: 'official', text: p.name }],
    telecom,
    gender: p.gender === 'MALE' ? 'male' : p.gender === 'FEMALE' ? 'female' : 'other',
    birthDate: isoDay(p.birthDate),
    address: view.contact && p.address ? [{ use: 'home', text: p.address }] : undefined,
    contact:
      view.contact && p.emergencyContactName
        ? [
            {
              relationship: [
                {
                  coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0131', code: 'C' }],
                  text: '緊急聯絡人',
                },
              ],
              name: { text: p.emergencyContactName },
              telecom: p.emergencyContactPhone
                ? [{ system: 'phone', value: p.emergencyContactPhone }]
                : undefined,
            },
          ]
        : undefined,
    managingOrganization: ref('Organization', clinic.id, clinic.name),
  };
}

export function toFhirOrganization(clinic: Clinic): FhirResource {
  return {
    resourceType: 'Organization',
    id: clinic.id,
    meta: { profile: [TWCORE_PROFILES.Organization] },
    identifier: [{ system: 'urn:yangbenbu:clinic', value: clinic.slug }],
    active: true,
    type: [
      {
        coding: [
          { system: 'http://terminology.hl7.org/CodeSystem/organization-type', code: 'prov' },
        ],
        text: '中醫診所',
      },
    ],
    name: clinic.name,
  };
}

export function toFhirPractitioner(staff: Pick<Staff, 'id' | 'name'>): FhirResource {
  return {
    resourceType: 'Practitioner',
    id: staff.id,
    meta: { profile: [TWCORE_PROFILES.Practitioner] },
    active: true,
    name: [{ text: staff.name }],
  };
}

const ENCOUNTER_STATUS: Record<Visit['status'], string> = {
  CHECKED_IN: 'arrived',
  WAITING: 'arrived',
  IN_CONSULTATION: 'in-progress',
  IN_TREATMENT: 'in-progress',
  PENDING_CHECKOUT: 'in-progress',
  COMPLETED: 'finished',
  CANCELLED: 'cancelled',
};

export function toFhirEncounter(
  v: Visit & { doctor: Pick<Staff, 'id' | 'name'> | null },
  serviceNames: string[],
  clinic: Clinic,
): FhirResource {
  return {
    resourceType: 'Encounter',
    id: v.id,
    meta: {
      // 版本號：寫入 API 以 If-Match 比對，避免覆蓋別人剛做的修改
      versionId: String(v.updatedAt.getTime()),
      profile: [TWCORE_PROFILES.Encounter],
      lastUpdated: v.updatedAt.toISOString(),
    },
    identifier: v.hisVisitNo
      ? [{ system: clinicIdentifierSystem(clinic.slug, 'his-visit-no'), value: v.hisVisitNo }]
      : undefined,
    status: ENCOUNTER_STATUS[v.status],
    class: { system: FHIR_SYSTEMS.actCode, code: 'AMB', display: 'ambulatory' },
    serviceType: serviceNames.length > 0 ? { text: serviceNames.join('、') } : undefined,
    subject: ref('Patient', v.patientId),
    participant: v.doctor
      ? [{ individual: ref('Practitioner', v.doctor.id, v.doctor.name) }]
      : undefined,
    appointment: v.appointmentId ? [ref('Appointment', v.appointmentId)] : undefined,
    period: {
      start: v.checkedInAt.toISOString(),
      end: v.completedAt?.toISOString(),
    },
    serviceProvider: ref('Organization', clinic.id, clinic.name),
  };
}

export function toFhirObservation(o: Observation): FhirResource {
  const spec = OBSERVATION_TYPES[o.type];
  const fhir = OBSERVATION_FHIR[o.type];
  const quantity = (value: number) => ({
    value,
    unit: spec.unit,
    system: FHIR_SYSTEMS.ucum,
    code: fhir.ucum,
  });
  const loinc = (code: string, display: string) => ({
    coding: [{ system: FHIR_SYSTEMS.loinc, code, display }],
    text: display,
  });
  const base: FhirResource = {
    resourceType: 'Observation',
    id: o.id,
    meta: { profile: [fhir.profile] },
    // HIS 回寫的資料保留 HIS 的 identifier，方便對照
    identifier: o.hisIdentifier
      ? [
          {
            system: o.hisIdentifier.slice(0, o.hisIdentifier.indexOf('|')),
            value: o.hisIdentifier.slice(o.hisIdentifier.indexOf('|') + 1),
          },
        ]
      : undefined,
    status: 'final',
    category: [{ coding: [{ system: FHIR_SYSTEMS.observationCategory, code: fhir.category }] }],
    code: loinc(spec.loinc, spec.label),
    subject: ref('Patient', o.patientId),
    effectiveDateTime: o.observedAt.toISOString(),
    performer:
      o.source === 'PATIENT'
        ? [ref('Patient', o.patientId)]
        : o.recordedById
          ? [ref('Practitioner', o.recordedById)]
          : undefined,
    note: o.note ? [{ text: o.note }] : undefined,
  };
  if (o.type === 'BLOOD_PRESSURE') {
    base.component = [
      { code: loinc(LOINC_SYSTOLIC, '收縮壓'), valueQuantity: quantity(Number(o.value)) },
      {
        code: loinc(LOINC_DIASTOLIC, '舒張壓'),
        valueQuantity: quantity(Number(o.value2 ?? 0)),
      },
    ];
  } else {
    base.valueQuantity = quantity(Number(o.value));
  }
  return base;
}

function answerItems(questions: Question[], answers: Answers, optionSystem: string): unknown[] {
  const items: unknown[] = [];
  for (const q of questions) {
    const a = answers[q.id];
    if (a === undefined || a === '' || (Array.isArray(a) && a.length === 0)) continue;
    let answer: unknown[];
    switch (q.type) {
      case 'single':
      case 'multi': {
        const values = Array.isArray(a) ? a : [String(a)];
        answer = values.map((v) => ({
          valueCoding: {
            // 選項代碼只在該題有意義：以「問卷:題目」作為代碼系統
            system: `${optionSystem}:${q.id}`,
            code: v,
            display: q.options.find((o) => o.value === v)?.label ?? v,
          },
        }));
        break;
      }
      case 'scale':
        answer = [{ valueInteger: Number(a) }];
        break;
      case 'number':
        answer = [{ valueDecimal: Number(a) }];
        break;
      default:
        answer = [{ valueString: String(a) }];
    }
    items.push({ linkId: q.id, text: q.text, answer });
  }
  return items;
}

/** 問卷定義的 canonical：診所命名空間 + 範本代碼（版本另以 `|版本` 標示） */
export const questionnaireCanonical = (clinic: Pick<Clinic, 'slug'>, code: string) =>
  `urn:yangbenbu:${clinic.slug}:questionnaire:${code}`;

/** Questionnaire 資源 ID：範本 ID + 版本，每個版本的題目都可單獨取得 */
export const questionnaireId = (templateId: string, version: number) => `${templateId}-v${version}`;

export function toFhirQuestionnaireResponse(
  r: QuestionnaireResponse & { template: { code: string; name: string } },
  answers: Answers,
  clinic: Clinic,
  baseUrl: string,
): FhirResource {
  const snapshot = r.definitionSnapshot as { questions?: Question[] } | null;
  const result = r.result as { summary?: string | null } | null;
  const questionnaire = questionnaireCanonical(clinic, r.template.code);
  return {
    resourceType: 'QuestionnaireResponse',
    id: r.id,
    meta: { profile: [TWCORE_PROFILES.QuestionnaireResponse] },
    questionnaire: `${questionnaire}|${r.templateVersion}`,
    // TW Core 擴充（掛在 QuestionnaireResponse 本身）：可直接取得問卷定義的網址
    extension: [
      {
        url: TWCORE_QUESTIONNAIRE_URL_EXT,
        valueUri: `${baseUrl}/Questionnaire/${questionnaireId(r.templateId, r.templateVersion)}`,
      },
    ],
    status: 'completed',
    subject: ref('Patient', r.patientId),
    encounter: r.visitId ? ref('Encounter', r.visitId) : undefined,
    authored: r.submittedAt.toISOString(),
    source:
      r.source === 'STAFF'
        ? r.filledById
          ? ref('Practitioner', r.filledById)
          : undefined
        : ref('Patient', r.patientId),
    // 計分結果（體質判定）以文字附上，方便對方系統直接顯示
    text:
      (result?.summary ?? r.summary)
        ? {
            status: 'generated',
            div: `<div xmlns="http://www.w3.org/1999/xhtml">${escapeHtml(
              `${r.template.name}：${result?.summary ?? r.summary}`,
            )}</div>`,
          }
        : undefined,
    item: answerItems(snapshot?.questions ?? [], answers, questionnaire),
  };
}

export interface QuestionnaireVersion {
  templateId: string;
  code: string;
  name: string;
  description: string | null;
  version: number;
  /** 是否為範本目前的版本（舊版本一律標示為 retired） */
  current: boolean;
  isActive: boolean;
  questions: Question[];
  updatedAt: Date;
}

const EXT = {
  minValue: 'http://hl7.org/fhir/StructureDefinition/minValue',
  maxValue: 'http://hl7.org/fhir/StructureDefinition/maxValue',
  itemControl: 'http://hl7.org/fhir/StructureDefinition/questionnaire-itemControl',
};

/** 問卷題目 → Questionnaire.item；與 QuestionnaireResponse 的答案型別一一對應 */
function questionItem(q: Question, optionSystem: string): Record<string, unknown> {
  const item: Record<string, unknown> = { linkId: q.id, text: q.text, required: q.required };
  const range = (min: number | undefined, max: number | undefined, kind: 'Integer' | 'Decimal') =>
    [
      min !== undefined ? { url: EXT.minValue, [`value${kind}`]: min } : null,
      max !== undefined ? { url: EXT.maxValue, [`value${kind}`]: max } : null,
    ].filter(Boolean);
  switch (q.type) {
    case 'single':
    case 'multi':
      item.type = 'choice';
      if (q.type === 'multi') item.repeats = true;
      item.answerOption = q.options.map((o) => ({
        valueCoding: { system: `${optionSystem}:${q.id}`, code: o.value, display: o.label },
      }));
      break;
    case 'scale':
      item.type = 'integer';
      item.extension = range(q.min, q.max, 'Integer');
      break;
    case 'number':
      item.type = 'decimal';
      item.extension = range(q.min, q.max, 'Decimal');
      break;
    default:
      item.type = 'text';
      item.maxLength = q.maxLength;
  }
  if (q.help) {
    item.item = [
      {
        linkId: `${q.id}_help`,
        type: 'display',
        text: q.help,
        extension: [
          {
            url: EXT.itemControl,
            valueCodeableConcept: {
              coding: [{ system: 'http://hl7.org/fhir/questionnaire-item-control', code: 'help' }],
            },
          },
        ],
      },
    ];
  }
  return item;
}

export function toFhirQuestionnaire(v: QuestionnaireVersion, clinic: Clinic): FhirResource {
  const url = questionnaireCanonical(clinic, v.code);
  return {
    resourceType: 'Questionnaire',
    id: questionnaireId(v.templateId, v.version),
    url,
    version: String(v.version),
    // 可供程式使用的名稱：範本代碼轉成大駝峰（例如 TCM_CONSTITUTION → TcmConstitution）
    name: v.code
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase())
      .join(''),
    title: v.name,
    status: v.current && v.isActive ? 'active' : 'retired',
    subjectType: ['Patient'],
    date: v.current ? v.updatedAt.toISOString() : undefined,
    publisher: clinic.name,
    description: v.description ?? undefined,
    item: v.questions.map((q) => questionItem(q, url)),
  };
}

const APPOINTMENT_STATUS: Record<Appointment['status'], string> = {
  BOOKED: 'booked',
  CONFIRMED: 'booked',
  CHECKED_IN: 'checked-in',
  NO_SHOW: 'noshow',
  CANCELLED: 'cancelled',
};

export function toFhirAppointment(
  a: Appointment & {
    doctor: Pick<Staff, 'id' | 'name'>;
    visit: Pick<Visit, 'status'> | null;
  },
  serviceName: string | null,
): FhirResource {
  const status =
    a.status === 'CHECKED_IN' && a.visit?.status === 'COMPLETED'
      ? 'fulfilled'
      : APPOINTMENT_STATUS[a.status];
  return {
    resourceType: 'Appointment',
    id: a.id,
    meta: { lastUpdated: a.updatedAt.toISOString() },
    status,
    cancelationReason: a.cancelReason ? { text: a.cancelReason } : undefined,
    serviceType: serviceName ? [{ text: serviceName }] : undefined,
    start: a.startAt.toISOString(),
    end: a.endAt.toISOString(),
    created: a.createdAt.toISOString(),
    comment: a.note ?? undefined,
    participant: [
      { actor: ref('Patient', a.patientId), status: 'accepted' },
      { actor: ref('Practitioner', a.doctor.id, a.doctor.name), status: 'accepted' },
    ],
  };
}

export function toFhirMedicationDispense(m: MedicationDispense, clinic: Clinic): FhirResource {
  return {
    resourceType: 'MedicationDispense',
    id: m.id,
    meta: { profile: [TWCORE_PROFILES.MedicationDispense] },
    identifier: m.hisRxNo
      ? [{ system: `urn:yangbenbu:${clinic.slug}:his-rx-no`, value: m.hisRxNo }]
      : undefined,
    status: m.voidedAt ? 'entered-in-error' : 'completed',
    medicationCodeableConcept: { text: m.name },
    subject: ref('Patient', m.patientId),
    context: m.visitId ? ref('Encounter', m.visitId) : undefined,
    daysSupply: { value: m.days, unit: '天', system: FHIR_SYSTEMS.ucum, code: 'd' },
    whenHandedOver: isoDay(m.dispensedOn),
    note: [m.note, m.voidReason ? `作廢：${m.voidReason}` : null]
      .filter((t): t is string => !!t)
      .map((text) => ({ text })),
  };
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!,
  );
}

/** 移除 undefined 與空陣列，讓輸出符合 FHIR「不得有空元素」的規則 */
export function prune<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(prune).filter((v) => v !== undefined) as T;
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const p = prune(v);
      if (p === undefined || p === null) continue;
      if (Array.isArray(p) && p.length === 0) continue;
      if (typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length === 0) continue;
      out[k] = p;
    }
    return out as T;
  }
  return value;
}
