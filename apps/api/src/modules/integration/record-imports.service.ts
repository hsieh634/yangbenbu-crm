import { BadRequestException, Injectable } from '@nestjs/common';
import { type TenantTx, hashField } from '@yangbenbu/db';
import {
  IMPORT_LIMITS,
  RECORD_IMPORT_COLUMNS,
  type ParsedRecordImport,
  type ParsedRecordRow,
  type RecordImportColumn,
  type RecordImportKind,
  type RecordImportPreview,
  type RecordImportResult,
  type RecordImportRowAction,
  addDays,
  isValidTaiwanId,
  normalizeDoctorName,
  parseCsv,
  parseRecordImport,
  recordImportColumnLabel,
  zonedDateTime,
} from '@yangbenbu/shared';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { ClinicTimeService } from '../../common/clinic-time.service';
import { PrismaService } from '../../common/prisma.service';
import { env } from '../../config/env';
import { AuditService } from '../audit/audit.service';

/** 匯入預約未填時長、也對不到服務項目時的預設時長 */
const DEFAULT_DURATION_MINUTES = 30;

interface PlannedPatient {
  id: string;
  name: string;
  chartNo: string;
}

interface Planned {
  row: ParsedRecordRow;
  action: RecordImportRowAction;
  patient: PlannedPatient | null;
  summary: string;
  messages: string[];
  appointment?: {
    doctorId: string;
    serviceId: string | null;
    startAt: Date;
    endAt: Date;
    note: string | null;
  };
  medication?: {
    dispensedOn: string;
    days: number;
    name: string;
    rxNo: string | null;
    note: string | null;
  };
}

const dbDate = (d: string) => new Date(`${d}T00:00:00Z`);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * HIS 預約與領藥紀錄匯入。流程與病患名單相同：先預覽每列會新增、略過或拒絕，確認後才寫入。
 * - 以病歷號（或身分證字號）對應病患，對不到的列拒絕（請先匯入病患名單）
 * - 預約：醫師以姓名對應；只匯入尚未到來的預約；同病患、同醫師、同時間已有預約則略過
 * - 領藥：同一處方號，或同日、同藥名、同天數已有紀錄則略過；重複匯入同一份檔案不會重複建立
 */
@Injectable()
export class RecordImportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clinicTime: ClinicTimeService,
  ) {}

  private maxRows(): number {
    return env().DEMO_MODE ? IMPORT_LIMITS.demoMaxRows : IMPORT_LIMITS.maxRows;
  }

  private parse(kind: RecordImportKind, csv: string) {
    const parsed = parseRecordImport(kind, csv, this.maxRows());
    const bodyRows = Math.max(0, parseCsv(csv).length - 1);
    return { parsed, tooManyRows: bodyRows > this.maxRows() };
  }

  async preview(
    auth: AuthContext,
    kind: RecordImportKind,
    csv: string,
  ): Promise<RecordImportPreview> {
    const { parsed, tooManyRows } = this.parse(kind, csv);
    const planned =
      parsed.missingColumns.length > 0 || tooManyRows
        ? []
        : await this.prisma.tenant(auth.clinicId, (tx) => this.plan(tx, auth, parsed));
    const totals = { create: 0, skip: 0, error: 0 };
    for (const p of planned) totals[p.action]++;
    const columns = RECORD_IMPORT_COLUMNS[kind] as Record<string, { label: string }>;
    return {
      kind,
      headers: parsed.headers,
      columns: Object.entries(columns).map(([column, spec]) => ({
        column: column as RecordImportColumn,
        label: spec.label,
        header:
          parsed.mapping[column as RecordImportColumn] === undefined
            ? null
            : parsed.headers[parsed.mapping[column as RecordImportColumn]!]!,
      })),
      unmapped: parsed.unmapped,
      missingColumns: parsed.missingColumns.map((column) => ({
        column,
        label: column === 'chartNo' ? '病歷號或身分證字號' : recordImportColumnLabel(kind, column),
      })),
      tooManyRows,
      maxRows: this.maxRows(),
      totals,
      rows: planned.map((p) => ({
        line: p.row.line,
        chartNo: p.patient?.chartNo ?? p.row.chartNo,
        patientName: p.patient?.name ?? null,
        summary: p.summary,
        action: p.action,
        messages: p.messages,
      })),
    };
  }

  async import(
    auth: AuthContext,
    meta: RequestMeta,
    kind: RecordImportKind,
    csv: string,
  ): Promise<RecordImportResult> {
    const { parsed, tooManyRows } = this.parse(kind, csv);
    if (parsed.missingColumns.length > 0)
      throw new BadRequestException({
        code: 'IMPORT_MISSING_COLUMNS',
        message: `缺少必要欄位：${parsed.missingColumns
          .map((c) => (c === 'chartNo' ? '病歷號或身分證字號' : recordImportColumnLabel(kind, c)))
          .join('、')}`,
      });
    if (tooManyRows)
      throw new BadRequestException({
        code: 'IMPORT_TOO_MANY_ROWS',
        message: env().DEMO_MODE
          ? `示範站每次最多匯入 ${this.maxRows()} 筆`
          : `每次最多匯入 ${this.maxRows()} 筆，請分批匯入`,
      });

    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const planned = await this.plan(tx, auth, parsed);
      const creates = planned.filter((p) => p.action === 'create');
      if (kind === 'appointments') {
        await tx.appointment.createMany({
          data: creates.map((p) => ({
            patientId: p.patient!.id,
            doctorId: p.appointment!.doctorId,
            serviceId: p.appointment!.serviceId,
            startAt: p.appointment!.startAt,
            endAt: p.appointment!.endAt,
            note: p.appointment!.note,
            source: 'HIS_IMPORT' as const,
            createdById: auth.staffId,
          })),
        });
      } else {
        await tx.medicationDispense.createMany({
          data: creates.map((p) => {
            const m = p.medication!;
            return {
              patientId: p.patient!.id,
              name: m.name,
              days: m.days,
              dispensedOn: dbDate(m.dispensedOn),
              nextEligibleOn: dbDate(addDays(m.dispensedOn, m.days)),
              hisRxNo: m.rxNo,
              note: m.note,
              isImported: true,
              createdById: auth.staffId,
            };
          }),
        });
      }
      const result: RecordImportResult = {
        created: creates.length,
        skipped: planned.filter((p) => p.action === 'skip').length,
        failed: planned.filter((p) => p.action === 'error').length,
      };
      await this.audit.log(
        tx,
        auth,
        meta,
        kind === 'appointments' ? 'appointment.import' : 'medication.import',
        {
          resourceType: kind === 'appointments' ? 'Appointment' : 'MedicationDispense',
          metadata: {
            ...result,
            rows: parsed.rows.length,
            // 稽核只記病歷號，不記姓名等個資
            chartNos: [...new Set(creates.map((p) => p.patient!.chartNo))].slice(0, 200),
          },
        },
      );
      return result;
    });
  }

  private async plan(
    tx: TenantTx,
    auth: AuthContext,
    parsed: ParsedRecordImport,
  ): Promise<Planned[]> {
    const tz = await this.clinicTime.timezone(auth.clinicId);
    const now = new Date();
    const today = await this.clinicTime.today(auth.clinicId, now);

    // ── 病患 ───────────────────────────────────────────────────────
    const chartNos = [...new Set(parsed.rows.flatMap((r) => (r.chartNo ? [r.chartNo] : [])))];
    const idHashes = [
      ...new Set(
        parsed.rows.flatMap((r) =>
          r.nationalId && isValidTaiwanId(r.nationalId) ? [hashField(r.nationalId)] : [],
        ),
      ),
    ];
    const patients = await tx.patient.findMany({
      where: {
        deletedAt: null,
        OR: [
          ...(chartNos.length ? [{ chartNo: { in: chartNos, mode: 'insensitive' as const } }] : []),
          ...(idHashes.length ? [{ nationalIdHash: { in: idHashes } }] : []),
        ],
      },
      select: { id: true, name: true, chartNo: true, nationalIdHash: true },
    });
    const byChart = new Map(patients.map((p) => [p.chartNo.toUpperCase(), p]));
    const byId = new Map(
      patients.flatMap((p) => (p.nationalIdHash ? [[p.nationalIdHash, p]] : [])),
    );
    const findPatient = (r: ParsedRecordRow) => {
      const byChartNo = r.chartNo ? byChart.get(r.chartNo.toUpperCase()) : undefined;
      if (byChartNo) return byChartNo;
      if (r.nationalId && isValidTaiwanId(r.nationalId))
        return byId.get(hashField(r.nationalId)) ?? null;
      return null;
    };

    // ── 預約：醫師、服務項目、既有預約 ─────────────────────────────
    const doctors = new Map<string, string>();
    const services = new Map<string, { id: string; durationMinutes: number }>();
    if (parsed.kind === 'appointments') {
      const memberships = await tx.clinicMembership.findMany({
        where: {
          clinicId: auth.clinicId,
          role: 'DOCTOR',
          isActive: true,
          staff: { isActive: true },
        },
        select: { staff: { select: { id: true, name: true } } },
      });
      for (const m of memberships) doctors.set(normalizeDoctorName(m.staff.name), m.staff.id);
      for (const s of await tx.service.findMany({ where: { isActive: true } })) {
        services.set(s.name.replace(/\s/g, ''), s);
        services.set(s.code.toUpperCase(), s);
      }
    }
    const patientIds = patients.map((p) => p.id);
    const existingAppts =
      parsed.kind === 'appointments' && patientIds.length
        ? await tx.appointment.findMany({
            where: {
              patientId: { in: patientIds },
              status: { not: 'CANCELLED' },
              startAt: { gte: now },
            },
            select: { patientId: true, doctorId: true, startAt: true },
          })
        : [];
    const apptKeys = new Set(
      existingAppts.map((a) => `${a.patientId}|${a.doctorId}|${a.startAt.toISOString()}`),
    );

    // ── 領藥：既有紀錄 ────────────────────────────────────────────
    const existingRx =
      parsed.kind === 'medications' && patientIds.length
        ? await tx.medicationDispense.findMany({
            where: { patientId: { in: patientIds }, voidedAt: null },
            select: { patientId: true, hisRxNo: true, dispensedOn: true, name: true, days: true },
          })
        : [];
    const rxNoKeys = new Set(
      existingRx.flatMap((d) => (d.hisRxNo ? [`${d.patientId}|${d.hisRxNo}`] : [])),
    );
    const rxKeys = new Set(
      existingRx.map((d) => `${d.patientId}|${isoDay(d.dispensedOn)}|${d.name}|${d.days}`),
    );

    const seenInFile = new Map<string, number>();
    return parsed.rows.map((row): Planned => {
      const patient = findPatient(row);
      const base = {
        row,
        patient: patient ? { id: patient.id, name: patient.name, chartNo: patient.chartNo } : null,
      };
      const error = (summary: string, messages: string[]): Planned => ({
        ...base,
        action: 'error',
        summary,
        messages,
      });

      if (row.kind === 'appointments') {
        const d = row.data;
        const summary = d
          ? `${d.date.slice(5).replace('-', '/')} ${d.time} ${d.doctorName}${d.service ? `・${d.service}` : ''}`
          : '';
        if (!d) return error(summary, row.errors);
        const messages: string[] = [];
        if (!patient)
          messages.push(
            `找不到病歷號 ${row.chartNo ?? row.nationalId ?? ''} 的病患，請先匯入病患名單`,
          );
        const doctorId = doctors.get(d.doctorName);
        if (!doctorId) messages.push(`找不到醫師「${d.doctorName}」，請確認姓名與員工帳號相同`);
        const service = d.service
          ? (services.get(d.service.replace(/\s/g, '')) ?? services.get(d.service.toUpperCase()))
          : undefined;
        if (d.service && !service) messages.push(`找不到服務項目「${d.service}」，將以未指定匯入`);
        const [h, m] = d.time.split(':').map(Number) as [number, number];
        const startAt = zonedDateTime(d.date, h * 60 + m, tz);
        if (startAt <= now) messages.push('預約時間已過，只匯入尚未到來的預約');
        const blocking = messages.filter((msg) => !msg.startsWith('找不到服務項目'));
        if (blocking.length > 0) return error(summary, messages);

        const key = `${patient!.id}|${doctorId}|${startAt.toISOString()}`;
        if (apptKeys.has(key))
          return { ...base, action: 'skip', summary, messages: ['已有相同的預約'] };
        const prev = seenInFile.get(key);
        if (prev) return { ...base, action: 'skip', summary, messages: [`與第 ${prev} 列重複`] };
        seenInFile.set(key, row.line);
        const minutes = d.durationMinutes ?? service?.durationMinutes ?? DEFAULT_DURATION_MINUTES;
        return {
          ...base,
          action: 'create',
          summary,
          messages,
          appointment: {
            doctorId: doctorId!,
            serviceId: service?.id ?? null,
            startAt,
            endAt: new Date(startAt.getTime() + minutes * 60_000),
            note: d.note,
          },
        };
      }

      const d = row.data;
      const summary = d ? `${d.dispensedOn.replaceAll('-', '/')} ${d.name} ${d.days} 天` : '';
      if (!d) return error(summary, row.errors);
      const messages: string[] = [];
      if (!patient)
        messages.push(
          `找不到病歷號 ${row.chartNo ?? row.nationalId ?? ''} 的病患，請先匯入病患名單`,
        );
      if (d.dispensedOn > today) messages.push('領藥日期不能晚於今天');
      if (messages.length > 0) return error(summary, messages);

      const rxKey = d.rxNo ? `${patient!.id}|${d.rxNo}` : null;
      const key = `${patient!.id}|${d.dispensedOn}|${d.name}|${d.days}`;
      if ((rxKey && rxNoKeys.has(rxKey)) || rxKeys.has(key))
        return { ...base, action: 'skip', summary, messages: ['已有相同的領藥紀錄'] };
      const fileKey = rxKey ?? key;
      const prev = seenInFile.get(fileKey);
      if (prev) return { ...base, action: 'skip', summary, messages: [`與第 ${prev} 列重複`] };
      seenInFile.set(fileKey, row.line);
      return { ...base, action: 'create', summary, messages, medication: d };
    });
  }
}
