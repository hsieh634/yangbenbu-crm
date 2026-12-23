import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  BULK_EXPORT_STATUS_LABELS,
  FHIR_CONTENT_TYPE,
  FHIR_NDJSON_CONTENT_TYPE,
} from '@yangbenbu/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import {
  AllowApiKey,
  AllowSmart,
  CurrentAuth,
  Public,
  ReqMeta,
  RequirePermissions,
} from '../../common/decorators';
import { UuidPipe } from '../../common/uuid.pipe';
import { env } from '../../config/env';
import { BulkExportService } from './bulk-export.service';
import { fhirBaseUrl } from './fhir-base-url';
import { FhirWriteService } from './fhir-write.service';
import { FhirService, type SearchParams } from './fhir.service';

export { fhirBaseUrl } from './fhir-base-url';

const bulkFileUrl = (jobId: string, type: string) =>
  `${fhirBaseUrl()}/bulk-files/${jobId}/${type}.ndjson`;
const NDJSON_FORMATS = ['application/fhir+ndjson', 'application/ndjson', 'ndjson'];
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const pickParams = (q: Record<string, unknown>): SearchParams => {
  const s = (k: string) => (typeof q[k] === 'string' ? (q[k] as string) : undefined);
  return {
    patient: s('patient') ?? s('subject'),
    identifier: s('identifier'),
    code: s('code'),
    url: s('url'),
    _count: s('_count'),
    _offset: s('_offset'),
  };
};

/**
 * FHIR R4 唯讀 API：/api/v1/fhir
 * 員工登入（cookie）、介接 API 金鑰或病患授權的 SMART App（Bearer）皆可呼叫，權限依身分過濾。
 */
@Controller('fhir')
@AllowApiKey()
@AllowSmart()
export class FhirController {
  constructor(
    private readonly fhir: FhirService,
    private readonly bulk: BulkExportService,
    private readonly writer: FhirWriteService,
  ) {}

  // ── 寫入（HIS 回寫）：需要「HIS 回寫」範圍的金鑰，或具相同權限的員工 ───────────

  /** 新增健康數據；If-None-Exist: identifier=system|value 為條件式新增（重送不會重複） */
  @Post('Observation')
  @RequirePermissions('his:write')
  async createObservation(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Body() body: unknown,
    @Headers('if-none-exist') ifNoneExist: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { created, resource } = await this.writer.createObservation(
      auth,
      meta,
      body,
      ifNoneExist,
    );
    void reply
      .status(created ? 201 : 200)
      .header('content-type', `${FHIR_CONTENT_TYPE}; charset=utf-8`)
      .header('location', `${fhirBaseUrl()}/Observation/${resource.id}`);
    return resource;
  }

  /** 就診完成／取消與 HIS 就診序號；If-Match: W/"版本" 不符時回 412 */
  @Put('Encounter/:id')
  @RequirePermissions('his:write')
  async updateEncounter(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const resource = await this.writer.updateEncounter(auth, meta, id, body, ifMatch);
    const version = resource.meta?.versionId;
    void reply.header('content-type', `${FHIR_CONTENT_TYPE}; charset=utf-8`);
    if (version) void reply.header('etag', `W/"${version}"`);
    return resource;
  }

  // ── Bulk Data（$export）：大型診所的非同步匯出 ───────────────────
  // 依 FHIR Bulk Data Access IG：Prefer: respond-async → 202 + Content-Location，輪詢狀態，下載 NDJSON

  @Get('$export')
  kickoffSystem(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Headers('prefer') prefer: string | undefined,
    @Query() query: Record<string, unknown>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.kickoff(auth, meta, prefer, query, req, reply);
  }

  /** Patient 層級：所有病患與其相關資料（本系統的資料都屬於病患，結果與系統層級相同） */
  @Get('Patient/$export')
  kickoffPatient(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Headers('prefer') prefer: string | undefined,
    @Query() query: Record<string, unknown>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.kickoff(auth, meta, prefer, query, req, reply);
  }

  private async kickoff(
    auth: AuthContext,
    meta: RequestMeta,
    prefer: string | undefined,
    query: Record<string, unknown>,
    req: FastifyRequest,
    reply: FastifyReply,
  ) {
    if (!/respond-async/i.test(prefer ?? ''))
      throw new BadRequestException({
        code: 'PREFER_ASYNC_REQUIRED',
        message: '請加上 Prefer: respond-async 標頭（Bulk Data 為非同步匯出）',
      });
    const str = (k: string) => (typeof query[k] === 'string' ? (query[k] as string) : undefined);
    const format = str('_outputFormat');
    if (format && !NDJSON_FORMATS.includes(format))
      throw new BadRequestException({
        code: 'INVALID_PARAM',
        message: '_outputFormat 只支援 application/fhir+ndjson',
      });
    const sinceText = str('_since');
    if (sinceText !== undefined && (!INSTANT.test(sinceText) || isNaN(Date.parse(sinceText))))
      throw new BadRequestException({
        code: 'INVALID_PARAM',
        message: '_since 必須是含時區的時間，例如 2026-01-01T00:00:00+08:00',
      });
    const types = (str('_type') ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const id = await this.bulk.kickoff(auth, meta, {
      types: [...new Set(types)],
      since: sinceText ? new Date(sinceText) : null,
      requestUrl: `${env().PUBLIC_APP_URL.replace(/\/$/, '')}${req.url}`,
    });
    void reply.status(202).header('content-location', `${fhirBaseUrl()}/bulk-status/${id}`);
    return {
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'information', code: 'informational', diagnostics: '匯出已排入處理' }],
    };
  }

  @Get('bulk-status/:id')
  async bulkStatus(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { job, manifest } = await this.bulk.status(auth, id, bulkFileUrl);
    if (manifest) {
      void reply
        .header('content-type', 'application/json; charset=utf-8')
        .header('expires', job.expiresAt.toUTCString());
      return manifest;
    }
    if (job.status === 'FAILED') {
      void reply.status(500).header('content-type', `${FHIR_CONTENT_TYPE}; charset=utf-8`);
      return {
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'exception', diagnostics: job.error ?? '匯出失敗' }],
      };
    }
    void reply
      .status(202)
      .header('x-progress', encodeURIComponent(BULK_EXPORT_STATUS_LABELS[job.status]))
      .header('retry-after', '5');
    return '';
  }

  @Delete('bulk-status/:id')
  @HttpCode(202)
  async bulkCancel(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
  ) {
    await this.bulk.cancel(auth, meta, id);
    return '';
  }

  @Get('bulk-files/:id/:file')
  async bulkFile(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
    @Param('file') file: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const type = /^([A-Za-z]+)\.ndjson$/.exec(file)?.[1];
    if (!type) throw new BadRequestException({ code: 'INVALID_PARAM', message: '檔名格式不正確' });
    const content = await this.bulk.file(auth, meta, id, type);
    void reply.header('content-type', FHIR_NDJSON_CONTENT_TYPE);
    return content;
  }

  @Get('metadata')
  @Public()
  @Header('content-type', `${FHIR_CONTENT_TYPE}; charset=utf-8`)
  metadata() {
    return this.fhir.capabilityStatement(fhirBaseUrl());
  }

  @Get('Patient/:id/$everything')
  @Header('content-type', `${FHIR_CONTENT_TYPE}; charset=utf-8`)
  everything(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id') id: string,
  ) {
    return this.fhir.everything(auth, meta, id, fhirBaseUrl());
  }

  @Get(':type/:id')
  @Header('content-type', `${FHIR_CONTENT_TYPE}; charset=utf-8`)
  async read(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('type') type: string,
    @Param('id') id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const resource = await this.fhir.read(auth, meta, type, id, fhirBaseUrl());
    // 有版本號的資源（Encounter）回傳 ETag，寫入時以 If-Match 帶回
    const version = resource.meta?.versionId;
    if (version) void reply.header('etag', `W/"${version}"`);
    return resource;
  }

  @Get(':type')
  @Header('content-type', `${FHIR_CONTENT_TYPE}; charset=utf-8`)
  search(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('type') type: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.fhir.search(auth, meta, type, pickParams(query), fhirBaseUrl());
  }
}
