import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { FHIR_CONTENT_TYPE } from '@yangbenbu/shared';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { AllowApiKey, CurrentAuth, Public, ReqMeta } from '../../common/decorators';
import { env } from '../../config/env';
import { FhirService, type SearchParams } from './fhir.service';

export const fhirBaseUrl = () => `${env().PUBLIC_APP_URL.replace(/\/$/, '')}/api/v1/fhir`;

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
 * 員工登入（cookie）或介接 API 金鑰（Bearer）皆可呼叫，權限依身分過濾。
 */
@Controller('fhir')
@AllowApiKey()
export class FhirController {
  constructor(private readonly fhir: FhirService) {}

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
  read(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('type') type: string,
    @Param('id') id: string,
  ) {
    return this.fhir.read(auth, meta, type, id, fhirBaseUrl());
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
