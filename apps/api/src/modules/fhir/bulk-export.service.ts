import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { type BulkExportJob, decryptField, encryptField } from '@yangbenbu/db';
import {
  BULK_EXPORT_TTL_HOURS,
  type BulkExportJobItem,
  type FhirResource,
  type Permission,
} from '@yangbenbu/shared';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import { fhirBaseUrl } from './fhir-base-url';
import { FHIR_RESOURCES, FhirService, type FhirResourceType } from './fhir.service';

export interface BulkExportRequest {
  types: string[];
  since: Date | null;
  requestUrl: string;
}

export interface BulkManifest {
  transactionTime: string;
  request: string;
  requiresAccessToken: true;
  output: { type: string; url: string; count: number }[];
  error: never[];
}

const ACTIVE = ['QUEUED', 'RUNNING'] as const;

/**
 * FHIR Bulk Data 非同步匯出（$export）。
 * - 申請後在 API 背景產生，每種資源一個 NDJSON，加密存放，24 小時後刪除
 * - 只有申請者（同一位員工或同一把 API 金鑰）能查詢進度與下載
 * - 欄位依申請當下的權限：API 金鑰不含完整身分證字號
 * - 申請與每次下載都寫入稽核紀錄
 * API 重新啟動時，未完成的工作會重新排入處理。
 */
@Injectable()
export class BulkExportService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BulkExportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly fhir: FhirService,
  ) {}

  onApplicationBootstrap() {
    void this.resume().catch((err) => this.logger.error({ err }, '恢復匯出工作失敗'));
  }

  private async resume() {
    for (const { id: clinicId } of await this.prisma.clinic.findMany({ select: { id: true } })) {
      const jobs = await this.prisma.tenant(clinicId, async (tx) => {
        await tx.bulkExportJob.updateMany({
          where: { status: 'RUNNING' },
          data: { status: 'QUEUED' },
        });
        return tx.bulkExportJob.findMany({ where: { status: 'QUEUED' }, select: { id: true } });
      });
      for (const j of jobs) this.schedule(clinicId, j.id);
    }
  }

  /** 員工需要「匯出資料」權限；API 金鑰需要讀取 FHIR 的權限 */
  private assertCanExport(auth: AuthContext) {
    // 病患授權的 SMART App 只能讀取病患本人的資料，不能整批匯出
    if (auth.smart)
      throw new ForbiddenException({
        code: 'SMART_NOT_ALLOWED',
        message: 'SMART App 不能使用 Bulk Data 匯出',
      });
    const required: Permission = auth.apiKey ? 'patient:read' : 'data:export';
    if (!auth.permissions.has(required))
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '沒有匯出資料的權限' });
  }

  private isRequester(job: BulkExportJob, auth: AuthContext) {
    return (
      !auth.smart &&
      job.requestedById === auth.staffId &&
      (job.apiKeyId ?? null) === (auth.apiKey?.id ?? null)
    );
  }

  private async removeExpired(clinicId: string) {
    await this.prisma.tenant(clinicId, (tx) =>
      tx.bulkExportJob.deleteMany({ where: { expiresAt: { lt: new Date() } } }),
    );
  }

  async kickoff(auth: AuthContext, meta: RequestMeta, req: BulkExportRequest): Promise<string> {
    this.assertCanExport(auth);
    const allowed = this.fhir.exportableTypes(auth);
    for (const t of req.types) {
      if (!(t in FHIR_RESOURCES))
        throw new BadRequestException({ code: 'INVALID_PARAM', message: `不支援的資源類型：${t}` });
      if (!allowed.includes(t as FhirResourceType))
        throw new ForbiddenException({ code: 'FORBIDDEN', message: `沒有讀取 ${t} 的權限` });
    }
    await this.removeExpired(auth.clinicId);

    const job = await this.prisma.tenant(auth.clinicId, async (tx) => {
      const active = await tx.bulkExportJob.findFirst({
        where: {
          requestedById: auth.staffId,
          apiKeyId: auth.apiKey?.id ?? null,
          status: { in: [...ACTIVE] },
        },
      });
      if (active)
        throw new HttpException(
          {
            code: 'EXPORT_IN_PROGRESS',
            message: '上一次的匯出還在處理中，請完成或取消後再申請',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      const created = await tx.bulkExportJob.create({
        data: {
          requestedById: auth.staffId,
          apiKeyId: auth.apiKey?.id ?? null,
          apiKeyName: auth.apiKey?.name ?? null,
          role: auth.role,
          permissions: [...auth.permissions],
          types: req.types,
          since: req.since,
          requestUrl: req.requestUrl,
          expiresAt: new Date(Date.now() + BULK_EXPORT_TTL_HOURS * 3_600_000),
        },
      });
      await this.audit.log(tx, auth, meta, 'fhir.bulk_export.request', {
        resourceType: 'BulkExportJob',
        resourceId: created.id,
        metadata: {
          types: req.types.length ? req.types : 'all',
          since: req.since?.toISOString() ?? null,
          nationalIdIncluded: auth.permissions.has('patient:read_national_id'),
        },
      });
      return created;
    });
    this.schedule(auth.clinicId, job.id);
    return job.id;
  }

  private schedule(clinicId: string, jobId: string) {
    setImmediate(() => {
      void this.process(clinicId, jobId).catch((err) =>
        this.logger.error({ err, jobId }, '匯出工作失敗'),
      );
    });
  }

  /** 產生匯出檔（以 status 從 QUEUED 改成 RUNNING 來認領，避免重複處理） */
  async process(clinicId: string, jobId: string): Promise<void> {
    const claimed = await this.prisma.tenant(clinicId, (tx) =>
      tx.bulkExportJob.updateMany({
        where: { id: jobId, status: 'QUEUED' },
        data: { status: 'RUNNING', startedAt: new Date() },
      }),
    );
    if (claimed.count === 0) return;
    const job = await this.prisma.tenant(clinicId, (tx) =>
      tx.bulkExportJob.findUniqueOrThrow({ where: { id: jobId } }),
    );
    const auth: AuthContext = {
      sessionId: `bulk-export:${job.id}`,
      staffId: job.requestedById,
      staffName: '',
      clinicId,
      role: job.role,
      permissions: new Set(job.permissions as Permission[]),
      mfaEnabled: true,
      apiKey: job.apiKeyId ? { id: job.apiKeyId, name: job.apiKeyName ?? '' } : undefined,
    };

    try {
      const resources = await this.fhir.bulkResources(auth, fhirBaseUrl());
      const groups = groupForExport(resources, job.types, job.since);
      await this.prisma.tenant(clinicId, async (tx) => {
        const current = await tx.bulkExportJob.findUnique({ where: { id: jobId } });
        if (current?.status !== 'RUNNING') return; // 已取消
        await tx.bulkExportFile.createMany({
          data: [...groups].map(([type, list]) => ({
            jobId,
            type,
            count: list.length,
            contentEnc: encryptField(list.map((r) => JSON.stringify(r)).join('\n') + '\n'),
          })),
        });
        await tx.bulkExportJob.update({
          where: { id: jobId },
          data: { status: 'COMPLETED', completedAt: new Date() },
        });
      });
    } catch (err) {
      this.logger.error({ err, jobId }, '產生匯出檔失敗');
      await this.prisma.tenant(clinicId, (tx) =>
        tx.bulkExportJob.update({
          where: { id: jobId },
          data: { status: 'FAILED', error: '產生匯出檔時發生錯誤，請重新申請' },
        }),
      );
    }
  }

  private async findOwn(auth: AuthContext, id: string) {
    const job = await this.prisma.tenant(auth.clinicId, (tx) =>
      tx.bulkExportJob.findUnique({
        where: { id },
        include: { files: { select: { type: true, count: true }, orderBy: { type: 'asc' } } },
      }),
    );
    if (
      !job ||
      !this.isRequester(job, auth) ||
      job.expiresAt < new Date() ||
      job.status === 'CANCELLED'
    )
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: '找不到這次匯出，可能已過期或取消',
      });
    return job;
  }

  async status(auth: AuthContext, id: string, fileUrl: (jobId: string, type: string) => string) {
    const job = await this.findOwn(auth, id);
    const manifest: BulkManifest | null =
      job.status === 'COMPLETED'
        ? {
            transactionTime: (job.startedAt ?? job.createdAt).toISOString(),
            request: job.requestUrl,
            requiresAccessToken: true,
            output: job.files.map((f) => ({
              type: f.type,
              url: fileUrl(job.id, f.type),
              count: f.count,
            })),
            error: [],
          }
        : null;
    return { job, manifest };
  }

  async cancel(auth: AuthContext, meta: RequestMeta, id: string): Promise<void> {
    const job = await this.findOwn(auth, id);
    await this.prisma.tenant(auth.clinicId, async (tx) => {
      await tx.bulkExportFile.deleteMany({ where: { jobId: id } });
      await tx.bulkExportJob.update({ where: { id }, data: { status: 'CANCELLED' } });
      await this.audit.log(tx, auth, meta, 'fhir.bulk_export.cancel', {
        resourceType: 'BulkExportJob',
        resourceId: id,
        metadata: { status: job.status },
      });
    });
  }

  async file(auth: AuthContext, meta: RequestMeta, id: string, type: string): Promise<string> {
    const job = await this.findOwn(auth, id);
    if (job.status !== 'COMPLETED')
      throw new NotFoundException({ code: 'NOT_READY', message: '匯出尚未完成' });
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const f = await tx.bulkExportFile.findUnique({ where: { jobId_type: { jobId: id, type } } });
      if (!f) throw new NotFoundException({ code: 'NOT_FOUND', message: `這次匯出沒有 ${type}` });
      await this.audit.log(tx, auth, meta, 'fhir.bulk_export.download', {
        resourceType: 'BulkExportJob',
        resourceId: id,
        metadata: { type, count: f.count },
      });
      return decryptField(f.contentEnc);
    });
  }

  /** 後台畫面：自己申請過的匯出（最近 10 筆） */
  async list(
    auth: AuthContext,
    fileUrl: (jobId: string, type: string) => string,
  ): Promise<BulkExportJobItem[]> {
    await this.removeExpired(auth.clinicId);
    const jobs = await this.prisma.tenant(auth.clinicId, (tx) =>
      tx.bulkExportJob.findMany({
        where: { requestedById: auth.staffId, apiKeyId: null, status: { not: 'CANCELLED' } },
        include: { files: { select: { type: true, count: true }, orderBy: { type: 'asc' } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    );
    return jobs.map((j) => ({
      id: j.id,
      status: j.status,
      types: j.types,
      since: j.since?.toISOString() ?? null,
      createdAt: j.createdAt.toISOString(),
      completedAt: j.completedAt?.toISOString() ?? null,
      expiresAt: j.expiresAt.toISOString(),
      error: j.error,
      files: j.files.map((f) => ({ type: f.type, count: f.count, url: fileUrl(j.id, f.type) })),
    }));
  }
}

/**
 * 依資源類型分組（保留原本順序），套用 _type 與 _since。
 * _since 以 meta.lastUpdated 判斷；沒有更新時間的資源（例如問卷、醫師）一律輸出。
 */
export function groupForExport(
  resources: FhirResource[],
  types: string[],
  since: Date | null,
): Map<string, FhirResource[]> {
  const groups = new Map<string, FhirResource[]>();
  for (const r of resources) {
    if (types.length && !types.includes(r.resourceType)) continue;
    const updated = (r.meta as { lastUpdated?: string } | undefined)?.lastUpdated;
    if (since && updated && new Date(updated) < since) continue;
    const list = groups.get(r.resourceType) ?? [];
    list.push(r);
    groups.set(r.resourceType, list);
  }
  return groups;
}
