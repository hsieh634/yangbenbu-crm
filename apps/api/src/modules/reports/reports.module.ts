import { Controller, Get, Module, NotFoundException, Param, Query, Res } from '@nestjs/common';
import {
  REPORT_TYPES,
  reportQuerySchema,
  type ReportQuery,
  type ReportType,
} from '@yangbenbu/shared';
import type { FastifyReply } from 'fastify';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { ReportsService, toCsv } from './reports.service';

@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  /** 目前角色可以看的報表 */
  @Get()
  @RequirePermissions('report:read')
  available(@CurrentAuth() auth: AuthContext) {
    return { types: this.reports.allowedTypes(auth) };
  }

  @Get(':type')
  @RequirePermissions('report:read')
  async run(
    @CurrentAuth() auth: AuthContext,
    @Param('type') type: string,
    @Query(new ZodPipe(reportQuerySchema)) q: ReportQuery,
    @ReqMeta() meta: RequestMeta,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!REPORT_TYPES.includes(type as ReportType)) throw new NotFoundException();
    const result = await this.reports.run(auth, type as ReportType, q, meta);
    if (q.format === 'csv') {
      void reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="yangbenbu-${type}-${q.from}_${q.to}.csv"`,
        );
      return toCsv(result);
    }
    return result;
  }
}

@Module({ controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
