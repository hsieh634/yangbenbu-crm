import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Patch,
  type PipeTransform,
  Post,
  Res,
} from '@nestjs/common';
import {
  type ApiKeyCreated,
  type ApiKeyInfo,
  type ApiKeyScope,
  type ApiKeyItem,
  FHIR_CONTENT_TYPE,
  RECORD_IMPORT_KINDS,
  type RecordImportKind,
  apiKeyCreateSchema,
  recordImportRequestSchema,
  apiKeyUpdateSchema,
  patientImportRequestSchema,
} from '@yangbenbu/shared';
import type { FastifyReply } from 'fastify';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { AllowApiKey, CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { PrismaService } from '../../common/prisma.service';
import { UuidPipe } from '../../common/uuid.pipe';
import { env } from '../../config/env';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { AuditService } from '../audit/audit.service';
import { ApiKeyService } from '../auth/api-key.service';
import { BulkExportService } from '../fhir/bulk-export.service';
import { fhirBaseUrl } from '../fhir/fhir-base-url';
import { FhirService } from '../fhir/fhir.service';
import { ImportsService } from './imports.service';
import { RecordImportsService } from './record-imports.service';

/** 只接受 appointments、medications（patients 有自己的端點） */
@Injectable()
class RecordKindPipe implements PipeTransform<string, RecordImportKind> {
  transform(value: string): RecordImportKind {
    if ((RECORD_IMPORT_KINDS as readonly string[]).includes(value))
      return value as RecordImportKind;
    throw new NotFoundException({ code: 'NOT_FOUND', message: '不支援的匯入類型' });
  }
}

/** 每家診所同時有效的金鑰上限（每個介接對象一把即可） */
const MAX_ACTIVE_KEYS = 10;

@Controller()
export class IntegrationController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly apiKeys: ApiKeyService,
    private readonly fhir: FhirService,
    private readonly imports: ImportsService,
    private readonly recordImports: RecordImportsService,
    private readonly bulk: BulkExportService,
  ) {}

  // ── API 金鑰 ─────────────────────────────────────────────────────
  @Get('integration/api-keys')
  @RequirePermissions('integration:manage')
  async listKeys(@CurrentAuth() auth: AuthContext): Promise<ApiKeyItem[]> {
    const rows = await this.prisma.apiKey.findMany({
      where: { clinicId: auth.clinicId },
      include: { createdBy: { select: { name: true } } },
      orderBy: [{ revokedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }],
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      createdAt: r.createdAt.toISOString(),
      createdBy: r.createdBy.name,
      lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
      revokedAt: r.revokedAt?.toISOString() ?? null,
      allowedIps: r.allowedIps,
      scopes: r.scopes as ApiKeyScope[],
    }));
  }

  @Post('integration/api-keys')
  @RequirePermissions('integration:manage')
  async createKey(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Body(new ZodPipe(apiKeyCreateSchema)) body: z.output<typeof apiKeyCreateSchema>,
  ): Promise<ApiKeyCreated> {
    const active = await this.prisma.apiKey.findMany({
      where: { clinicId: auth.clinicId, revokedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    // 示範站所有試用者共用：滿額時自動撤銷最舊的一把，不讓前面的試用者擋住後面的人
    if (active.length >= MAX_ACTIVE_KEYS && env().DEMO_MODE) {
      await this.prisma.apiKey.update({
        where: { id: active[0]!.id },
        data: { revokedAt: new Date() },
      });
    } else if (active.length >= MAX_ACTIVE_KEYS)
      throw new ConflictException({
        code: 'TOO_MANY_API_KEYS',
        message: `有效金鑰最多 ${MAX_ACTIVE_KEYS} 把，請先撤銷不用的金鑰`,
      });
    const { key, prefix, keyHash } = this.apiKeys.generate();
    const row = await this.prisma.apiKey.create({
      data: {
        clinicId: auth.clinicId,
        name: body.name,
        prefix,
        keyHash,
        createdById: auth.staffId,
        allowedIps: body.allowedIps,
        scopes: body.scopes,
      },
    });
    await this.prisma.tenant(auth.clinicId, (tx) =>
      this.audit.log(tx, auth, meta, 'api_key.create', {
        resourceType: 'ApiKey',
        resourceId: row.id,
        metadata: { name: row.name, prefix, allowedIps: row.allowedIps, scopes: body.scopes },
      }),
    );
    return {
      id: row.id,
      name: row.name,
      prefix,
      key,
      createdAt: row.createdAt.toISOString(),
      createdBy: auth.staffName,
      lastUsedAt: null,
      revokedAt: null,
      allowedIps: row.allowedIps,
      scopes: body.scopes,
    };
  }

  /** 金鑰自我檢查：診所端同步程式啟動時確認金鑰、權限與連線（不需要特定權限） */
  @Get('integration/key-info')
  @AllowApiKey()
  keyInfo(@CurrentAuth() auth: AuthContext): Promise<ApiKeyInfo> {
    if (!auth.apiKey)
      throw new NotFoundException({ code: 'NOT_API_KEY', message: '請以 API 金鑰呼叫' });
    const apiKey = auth.apiKey;
    return this.prisma.clinic
      .findUniqueOrThrow({ where: { id: auth.clinicId }, select: { name: true } })
      .then((c) => ({
        clinic: c.name,
        name: apiKey.name,
        scopes: (apiKey.scopes ?? []) as ApiKeyScope[],
      }));
  }

  /** 修改允許的來源 IP（空陣列代表不限制） */
  @Patch('integration/api-keys/:id')
  @RequirePermissions('integration:manage')
  async updateKey(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(apiKeyUpdateSchema)) body: z.output<typeof apiKeyUpdateSchema>,
  ): Promise<{ allowedIps: string[] }> {
    const row = await this.prisma.apiKey.findFirst({ where: { id, clinicId: auth.clinicId } });
    if (!row) throw new NotFoundException({ code: 'NOT_FOUND', message: '找不到這把金鑰' });
    if (row.revokedAt)
      throw new ConflictException({ code: 'API_KEY_REVOKED', message: '這把金鑰已撤銷' });
    await this.prisma.apiKey.update({ where: { id }, data: { allowedIps: body.allowedIps } });
    await this.prisma.tenant(auth.clinicId, (tx) =>
      this.audit.log(tx, auth, meta, 'api_key.update', {
        resourceType: 'ApiKey',
        resourceId: id,
        metadata: { name: row.name, before: row.allowedIps, after: body.allowedIps },
      }),
    );
    return { allowedIps: body.allowedIps };
  }

  @Delete('integration/api-keys/:id')
  @HttpCode(204)
  @RequirePermissions('integration:manage')
  async revokeKey(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
  ): Promise<void> {
    const row = await this.prisma.apiKey.findFirst({ where: { id, clinicId: auth.clinicId } });
    if (!row) throw new NotFoundException({ code: 'NOT_FOUND', message: '找不到這把金鑰' });
    if (row.revokedAt) return;
    await this.prisma.apiKey.update({ where: { id }, data: { revokedAt: new Date() } });
    await this.prisma.tenant(auth.clinicId, (tx) =>
      this.audit.log(tx, auth, meta, 'api_key.revoke', {
        resourceType: 'ApiKey',
        resourceId: id,
        metadata: { name: row.name, prefix: row.prefix },
      }),
    );
  }

  // ── 全診所 FHIR 匯出 ──────────────────────────────────────────────
  @Get('integration/export')
  @RequirePermissions('data:export')
  async export(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const bundle = await this.fhir.exportAll(auth, meta, fhirBaseUrl());
    const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    void reply
      .header('content-type', `${FHIR_CONTENT_TYPE}; charset=utf-8`)
      .header('content-disposition', `attachment; filename="yangbenbu-fhir-${day}.json"`);
    return bundle;
  }

  /** 自己申請過的 Bulk Data 匯出（後台畫面顯示進度與下載連結） */
  @Get('integration/bulk-exports')
  @RequirePermissions('data:export')
  bulkExports(@CurrentAuth() auth: AuthContext) {
    return this.bulk.list(auth, (jobId, type) => `/api/v1/fhir/bulk-files/${jobId}/${type}.ndjson`);
  }

  // ── HIS 病患名單匯入 ──────────────────────────────────────────────
  // 以下匯入端點也接受具「HIS 資料匯入」範圍的 API 金鑰（診所端同步程式自動上傳）
  @Post('imports/patients/preview')
  @AllowApiKey()
  @HttpCode(200)
  @RequirePermissions('data:import')
  preview(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(patientImportRequestSchema))
    body: z.output<typeof patientImportRequestSchema>,
  ) {
    return this.imports.preview(auth, body.csv, body.updateExisting);
  }

  @Post('imports/patients')
  @AllowApiKey()
  @HttpCode(200)
  @RequirePermissions('data:import')
  importPatients(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Body(new ZodPipe(patientImportRequestSchema))
    body: z.output<typeof patientImportRequestSchema>,
  ) {
    return this.imports.import(auth, meta, body.csv, body.updateExisting);
  }

  // ── HIS 預約與領藥紀錄匯入 ────────────────────────────────────────
  @Post('imports/:kind/preview')
  @AllowApiKey()
  @HttpCode(200)
  @RequirePermissions('data:import')
  previewRecords(
    @CurrentAuth() auth: AuthContext,
    @Param('kind', RecordKindPipe) kind: RecordImportKind,
    @Body(new ZodPipe(recordImportRequestSchema)) body: z.output<typeof recordImportRequestSchema>,
  ) {
    return this.recordImports.preview(auth, kind, body.csv);
  }

  @Post('imports/:kind')
  @AllowApiKey()
  @HttpCode(200)
  @RequirePermissions('data:import')
  importRecords(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('kind', RecordKindPipe) kind: RecordImportKind,
    @Body(new ZodPipe(recordImportRequestSchema)) body: z.output<typeof recordImportRequestSchema>,
  ) {
    return this.recordImports.import(auth, meta, kind, body.csv);
  }
}
