import { Body, Controller, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import {
  carePlanActivateSchema,
  carePlanCloseSchema,
  carePlanCreateSchema,
  carePlanTemplateUpsertSchema,
  carePlanUpdateSchema,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { CarePlansService } from './care-plans.service';

@Controller()
export class CarePlansController {
  constructor(private readonly plans: CarePlansService) {}

  @Get('care-plan-templates')
  @RequirePermissions('care_plan:read')
  templates(@CurrentAuth() auth: AuthContext) {
    return this.plans.templates(auth);
  }

  @Post('care-plan-templates')
  @RequirePermissions('settings:manage')
  createTemplate(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(carePlanTemplateUpsertSchema))
    body: z.output<typeof carePlanTemplateUpsertSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.plans.upsertTemplate(auth, null, body, meta);
  }

  @Patch('care-plan-templates/:id')
  @RequirePermissions('settings:manage')
  updateTemplate(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(carePlanTemplateUpsertSchema))
    body: z.output<typeof carePlanTemplateUpsertSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.plans.upsertTemplate(auth, id, body, meta);
  }

  @Get('patients/:id/care-plans')
  @RequirePermissions('care_plan:read')
  list(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.plans.list(auth, id, meta);
  }

  @Post('patients/:id/care-plans')
  @RequirePermissions('care_plan:write')
  create(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(carePlanCreateSchema)) body: z.output<typeof carePlanCreateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.plans.create(auth, id, body, meta);
  }

  /** 醫師可改全部；健康管理師只能改飲食宜忌與生活建議（服務層檢查欄位） */
  @Patch('care-plans/:id')
  @RequirePermissions('care_plan:write_lifestyle')
  update(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(carePlanUpdateSchema)) body: z.output<typeof carePlanUpdateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.plans.update(auth, id, body, meta);
  }

  @Post('care-plans/:id/activate')
  @HttpCode(200)
  @RequirePermissions('care_plan:write')
  activate(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(carePlanActivateSchema)) body: z.output<typeof carePlanActivateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.plans.activate(auth, id, body.assigneeId, meta);
  }

  @Post('care-plans/:id/close')
  @HttpCode(200)
  @RequirePermissions('care_plan:write')
  close(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(carePlanCloseSchema)) body: z.output<typeof carePlanCloseSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.plans.close(auth, id, body, meta);
  }
}
