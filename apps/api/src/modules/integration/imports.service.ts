import { BadRequestException, Injectable } from '@nestjs/common';
import { type Patient, type TenantTx, encryptField, hashField } from '@yangbenbu/db';
import {
  IMPORT_COLUMNS,
  IMPORT_LIMITS,
  type ImportColumn,
  type ImportRowAction,
  type ParsedImport,
  type PatientImportPreview,
  type PatientImportResult,
  parsePatientImport,
} from '@yangbenbu/shared';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { advisoryLock } from '../../common/locks';
import { env } from '../../config/env';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';

type Row = ParsedImport['rows'][number];
interface Planned {
  row: Row;
  action: ImportRowAction;
  match: Patient | null;
  /** 新建時使用的病歷號 */
  chartNo: string | null;
  messages: string[];
  /** 更新時實際變動的欄位 */
  changes: Record<string, string | null>;
}

/** 匯入時可以更新的欄位：只更新聯絡資料，姓名、生日、病史以診所既有資料為準 */
const UPDATABLE = [
  'phone',
  'email',
  'address',
  'emergencyContactName',
  'emergencyContactPhone',
] as const;

/**
 * HIS 病患名單匯入。
 * 1. 預覽：解析 CSV、比對既有病患（病歷號或身分證字號），列出每列會新增、更新或略過
 * 2. 匯入：在同一個交易內重新比對再寫入，避免預覽後資料已被他人變更
 */
@Injectable()
export class ImportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private maxRows(): number {
    return env().DEMO_MODE ? IMPORT_LIMITS.demoMaxRows : IMPORT_LIMITS.maxRows;
  }

  async preview(
    auth: AuthContext,
    csv: string,
    updateExisting: boolean,
  ): Promise<PatientImportPreview> {
    const parsed = parsePatientImport(csv, this.maxRows());
    const tooManyRows = this.countBodyRows(parsed, csv) > this.maxRows();
    const planned =
      parsed.missingColumns.length > 0 || tooManyRows
        ? []
        : await this.prisma.tenant(auth.clinicId, (tx) =>
            this.plan(tx, auth, parsed, updateExisting),
          );
    return this.toPreview(parsed, planned, tooManyRows);
  }

  async import(
    auth: AuthContext,
    meta: RequestMeta,
    csv: string,
    updateExisting: boolean,
  ): Promise<PatientImportResult> {
    const parsed = parsePatientImport(csv, this.maxRows());
    if (parsed.missingColumns.length > 0)
      throw new BadRequestException({
        code: 'IMPORT_MISSING_COLUMNS',
        message: `缺少必要欄位：${parsed.missingColumns.map((c) => IMPORT_COLUMNS[c].label).join('、')}`,
      });
    if (this.countBodyRows(parsed, csv) > this.maxRows())
      throw new BadRequestException({
        code: 'IMPORT_TOO_MANY_ROWS',
        message: env().DEMO_MODE
          ? `示範站每次最多匯入 ${this.maxRows()} 筆`
          : `每次最多匯入 ${this.maxRows()} 筆，請分批匯入`,
      });

    return this.prisma.tenant(auth.clinicId, async (tx) => {
      // 與單筆建檔共用同一把鎖：匯入期間其他人建檔不會拿到重複的病歷號
      await advisoryLock(tx, `chart-no:${auth.clinicId}`);
      const planned = await this.plan(tx, auth, parsed, updateExisting);

      const creates = planned.filter((p) => p.action === 'create');
      const created = await tx.patient.createManyAndReturn({
        data: creates.map(({ row, chartNo }) => {
          const d = row.input!;
          const allergies = auth.permissions.has('patient:write_medical') ? d.allergies : null;
          return {
            chartNo: chartNo!,
            name: d.name,
            gender: d.gender,
            birthDate: new Date(`${d.birthDate}T00:00:00Z`),
            phone: d.phone,
            email: d.email ?? null,
            address: d.address ?? null,
            emergencyContactName: d.emergencyContactName ?? null,
            emergencyContactPhone: d.emergencyContactPhone ?? null,
            source: d.source ?? 'HIS 匯入',
            nationalIdEnc: d.nationalId ? encryptField(d.nationalId) : null,
            nationalIdHash: d.nationalId ? hashField(d.nationalId) : null,
            nationalIdLast4: d.nationalId?.slice(-4) ?? null,
            allergiesEnc: allergies ? encryptField(allergies) : null,
            hasAllergy: !!allergies,
            createdById: auth.staffId,
            updatedById: auth.staffId,
          };
        }),
        select: { id: true, chartNo: true },
      });

      const updates = planned.filter((p) => p.action === 'update');
      for (const u of updates) {
        await tx.patient.update({
          where: { id: u.match!.id },
          data: { ...u.changes, updatedById: auth.staffId },
        });
      }

      const result: PatientImportResult = {
        created: created.length,
        updated: updates.length,
        skipped: planned.filter((p) => p.action === 'skip').length,
        failed: planned.filter((p) => p.action === 'error').length,
      };
      await this.audit.log(tx, auth, meta, 'patient.import', {
        resourceType: 'Patient',
        metadata: {
          ...result,
          rows: parsed.rows.length,
          updateExisting,
          // 稽核只記病歷號，不記姓名等個資
          createdChartNos: created.slice(0, 200).map((c) => c.chartNo),
          updatedChartNos: updates.slice(0, 200).map((u) => u.match!.chartNo),
        },
      });
      return result;
    });
  }

  private countBodyRows(parsed: ParsedImport, csv: string): number {
    // 欄位不足或筆數過多時 parsePatientImport 不會逐列解析，這裡以換行粗估
    if (parsed.rows.length > 0) return parsed.rows.length;
    return Math.max(0, csv.split(/\r?\n/).filter((l) => l.trim() !== '').length - 1);
  }

  private async plan(
    tx: TenantTx,
    auth: AuthContext,
    parsed: ParsedImport,
    updateExisting: boolean,
  ): Promise<Planned[]> {
    const valid = parsed.rows.filter((r) => r.input);
    const chartNos = valid.map((r) => r.input!.chartNo).filter((v): v is string => !!v);
    const hashes = valid
      .map((r) => (r.input!.nationalId ? hashField(r.input!.nationalId) : null))
      .filter((v): v is string => !!v);
    const found = await tx.patient.findMany({
      where: { OR: [{ chartNo: { in: chartNos } }, { nationalIdHash: { in: hashes } }] },
    });
    const existing = found.filter((p) => !p.deletedAt);
    // 已刪除病患的病歷號與身分證字號仍佔用唯一索引，不可重用
    const deleted = found.filter((p) => p.deletedAt);
    const takenChartNos = new Set(found.map((p) => p.chartNo));
    const deletedHashes = new Set(
      deleted.map((p) => p.nationalIdHash).filter((v): v is string => !!v),
    );
    const byChart = new Map(existing.map((p) => [p.chartNo, p]));
    const byHash = new Map(
      existing.filter((p) => p.nationalIdHash).map((p) => [p.nationalIdHash!, p]),
    );

    // 檔案沒有病歷號的列：依序編號（跳過已存在與檔案內已使用的號碼）
    const reserved = new Set([...chartNos, ...takenChartNos]);
    const maxRow = await tx.$queryRaw<{ max: number | null }[]>`
      SELECT max(substring(chart_no from 2)::int) AS max
      FROM patient WHERE chart_no ~ '^P[0-9]{1,9}$'`;
    let next = (maxRow[0]?.max ?? 0) + 1;
    const nextChartNo = () => {
      let no: string;
      do no = `P${String(next++).padStart(5, '0')}`;
      while (reserved.has(no));
      reserved.add(no);
      return no;
    };

    const canWriteMedical = auth.permissions.has('patient:write_medical');
    return parsed.rows.map((row): Planned => {
      if (!row.input) {
        return {
          row,
          action: 'error',
          match: null,
          chartNo: null,
          messages: row.errors,
          changes: {},
        };
      }
      const d = row.input;
      const messages: string[] = [];
      const chartMatch = d.chartNo ? byChart.get(d.chartNo) : undefined;
      const idMatch = d.nationalId ? byHash.get(hashField(d.nationalId)) : undefined;
      if (chartMatch && idMatch && chartMatch.id !== idMatch.id) {
        return {
          row,
          action: 'error',
          match: null,
          chartNo: null,
          messages: [
            `病歷號對應到 ${chartMatch.chartNo}，身分證字號卻對應到 ${idMatch.chartNo}，請人工確認`,
          ],
          changes: {},
        };
      }
      const match = chartMatch ?? idMatch ?? null;
      if (!match && d.nationalId && deletedHashes.has(hashField(d.nationalId))) {
        return {
          row,
          action: 'error',
          match: null,
          chartNo: null,
          messages: ['此身分證字號屬於已刪除的病患，請先確認是否為同一人'],
          changes: {},
        };
      }
      if (!match && d.chartNo && takenChartNos.has(d.chartNo)) {
        return {
          row,
          action: 'error',
          match: null,
          chartNo: null,
          messages: [`病歷號 ${d.chartNo} 已被已刪除的病患使用`],
          changes: {},
        };
      }

      if (match) {
        if (d.chartNo && d.chartNo !== match.chartNo)
          messages.push(`以身分證字號比對到 ${match.chartNo}（檔案病歷號 ${d.chartNo}）`);
        if (match.name !== d.name) messages.push(`姓名不同（系統：${match.name}），以系統為準`);
        if (match.birthDate.toISOString().slice(0, 10) !== d.birthDate)
          messages.push('生日與系統不同，請確認是否為同一人');
        const changes: Record<string, string | null> = {};
        for (const f of UPDATABLE) {
          const value = d[f] ?? null;
          // 檔案留空不清除既有資料
          if (value && value !== match[f]) changes[f] = value;
        }
        if (!updateExisting) {
          return {
            row,
            action: 'skip',
            match,
            chartNo: null,
            messages: [`已建檔（病歷號 ${match.chartNo}）`, ...messages],
            changes: {},
          };
        }
        if (Object.keys(changes).length === 0) {
          return {
            row,
            action: 'skip',
            match,
            chartNo: null,
            messages: ['資料相同，不需更新', ...messages],
            changes,
          };
        }
        messages.unshift(
          `更新${Object.keys(changes)
            .map((f) => IMPORT_COLUMNS[f as ImportColumn].label)
            .join('、')}`,
        );
        return { row, action: 'update', match, chartNo: null, messages, changes };
      }

      if (d.allergies && !canWriteMedical) messages.push('您的角色不能寫入過敏史，此欄位將略過');
      const chartNo = d.chartNo ?? nextChartNo();
      if (!d.chartNo) messages.push(`自動編號 ${chartNo}`);
      return { row, action: 'create', match: null, chartNo, messages, changes: {} };
    });
  }

  private toPreview(
    parsed: ParsedImport,
    planned: Planned[],
    tooManyRows: boolean,
  ): PatientImportPreview {
    const totals: Record<ImportRowAction, number> = { create: 0, update: 0, skip: 0, error: 0 };
    for (const p of planned) totals[p.action]++;
    return {
      headers: parsed.headers,
      columns: (Object.keys(IMPORT_COLUMNS) as ImportColumn[]).map((column) => ({
        column,
        label: IMPORT_COLUMNS[column].label,
        header:
          parsed.mapping[column] !== undefined
            ? (parsed.headers[parsed.mapping[column]] ?? null)
            : null,
      })),
      unmapped: parsed.unmapped,
      missingColumns: parsed.missingColumns.map((column) => ({
        column,
        label: IMPORT_COLUMNS[column].label,
      })),
      tooManyRows,
      maxRows: this.maxRows(),
      totals,
      rows: planned.map((p) => ({
        line: p.row.line,
        name: p.row.name,
        chartNo: p.chartNo ?? p.row.chartNo,
        action: p.action,
        matchedChartNo: p.match?.chartNo ?? null,
        messages: p.messages,
      })),
    };
  }
}
