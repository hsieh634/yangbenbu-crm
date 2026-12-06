import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { responseCreateSchema, templateUpsertSchema, uuidSchema } from '@yangbenbu/shared';
import { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { QuestionnairesService } from './questionnaires.service';

const listQuery = z.object({ all: z.enum(['true', 'false']).default('false') });
const kioskQuery = z.object({ templateId: uuidSchema });

@Controller()
export class QuestionnairesController {
  constructor(private readonly questionnaires: QuestionnairesService) {}

  /** 範本不含個資，登入者皆可讀（發放問卷、設定頁都需要） */
  @Get('questionnaire-templates')
  templates(
    @CurrentAuth() auth: AuthContext,
    @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>,
  ) {
    return this.questionnaires.templates(auth, q.all === 'true');
  }

  @Post('questionnaire-templates')
  @RequirePermissions('settings:manage')
  createTemplate(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(templateUpsertSchema)) body: z.output<typeof templateUpsertSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.questionnaires.createTemplate(auth, body, meta);
  }

  @Patch('questionnaire-templates/:id')
  @RequirePermissions('settings:manage')
  updateTemplate(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(templateUpsertSchema)) body: z.output<typeof templateUpsertSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.questionnaires.updateTemplate(auth, id, body, meta);
  }

  @Get('patients/:id/questionnaire-kiosk')
  @RequirePermissions('questionnaire:assign')
  kiosk(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Query(new ZodPipe(kioskQuery)) q: z.infer<typeof kioskQuery>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.questionnaires.kiosk(auth, id, q.templateId, meta);
  }

  @Post('patients/:id/questionnaire-responses')
  @RequirePermissions('questionnaire:assign')
  submit(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(responseCreateSchema)) body: z.output<typeof responseCreateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.questionnaires.submit(auth, id, body, meta);
  }

  @Get('patients/:id/questionnaire-responses')
  @RequirePermissions('health:read')
  list(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.questionnaires.list(auth, id, meta);
  }

  @Get('questionnaire-responses/:id')
  @RequirePermissions('health:read')
  get(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.questionnaires.get(auth, id, meta);
  }
}
