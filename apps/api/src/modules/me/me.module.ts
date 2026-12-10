import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Module,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  isoDateSchema,
  meBookSchema,
  meDraftSchema,
  observationCreateSchema,
  PATIENT_OBSERVATION_TYPES,
} from '@yangbenbu/shared';
import { z } from 'zod';
import type { RequestMeta } from '../../common/auth-context';
import { Public, ReqMeta } from '../../common/decorators';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { CurrentPatient, PatientGuard, type PatientAuth } from '../patient-auth/patient.guard';
import { SchedulingModule } from '../scheduling/scheduling.module';
import { MeService } from './me.service';

const dateQuery = z.object({ date: isoDateSchema });

/** 病患端 API：不走員工認證，由 PatientGuard 驗證病患 Session 與有效綁定 */
@Controller('me')
@Public()
@UseGuards(PatientGuard)
export class MeController {
  constructor(private readonly me: MeService) {}

  @Get('home')
  home(@CurrentPatient() p: PatientAuth) {
    return this.me.home(p);
  }

  @Get('queue')
  queue(@CurrentPatient() p: PatientAuth) {
    return this.me.queue(p);
  }

  @Get('appointments')
  appointments(@CurrentPatient() p: PatientAuth) {
    return this.me.appointments(p);
  }

  @Get('availability')
  availability(
    @CurrentPatient() p: PatientAuth,
    @Query(new ZodPipe(dateQuery)) q: z.infer<typeof dateQuery>,
  ) {
    return this.me.availability(p, q.date);
  }

  @Post('appointments')
  book(
    @CurrentPatient() p: PatientAuth,
    @Body(new ZodPipe(meBookSchema)) body: z.output<typeof meBookSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.me.book(p, body, meta);
  }

  @Post('appointments/:id/cancel')
  @HttpCode(204)
  cancel(
    @CurrentPatient() p: PatientAuth,
    @Param('id', UuidPipe) id: string,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.me.cancel(p, id, meta);
  }

  @Get('questionnaires')
  invites(@CurrentPatient() p: PatientAuth) {
    return this.me.invites(p);
  }

  @Get('questionnaires/:id')
  invite(@CurrentPatient() p: PatientAuth, @Param('id', UuidPipe) id: string) {
    return this.me.invite(p, id);
  }

  @Put('questionnaires/:id/draft')
  @HttpCode(204)
  draft(
    @CurrentPatient() p: PatientAuth,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(meDraftSchema)) body: z.output<typeof meDraftSchema>,
  ) {
    return this.me.saveDraft(p, id, body.answers);
  }

  @Post('questionnaires/:id/submit')
  submit(
    @CurrentPatient() p: PatientAuth,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(meDraftSchema)) body: z.output<typeof meDraftSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.me.submit(p, id, body.answers, meta);
  }

  @Get('results')
  results(@CurrentPatient() p: PatientAuth) {
    return this.me.results(p);
  }

  @Get('observations')
  observations(@CurrentPatient() p: PatientAuth) {
    return this.me.observations(p);
  }

  @Post('observations')
  addObservation(
    @CurrentPatient() p: PatientAuth,
    @Body(new ZodPipe(observationCreateSchema)) body: z.output<typeof observationCreateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    if (!(PATIENT_OBSERVATION_TYPES as readonly string[]).includes(body.type)) {
      throw new BadRequestException({ code: 'TYPE_NOT_ALLOWED', message: '這個項目由診所量測' });
    }
    return this.me.addObservation(p, body, meta);
  }

  @Get('care-plan')
  carePlan(@CurrentPatient() p: PatientAuth) {
    return this.me.carePlan(p);
  }

  @Get('packages')
  packages(@CurrentPatient() p: PatientAuth) {
    return this.me.packages(p);
  }

  @Get('dispenses')
  dispenses(@CurrentPatient() p: PatientAuth) {
    return this.me.dispenses(p);
  }
}

@Module({ imports: [SchedulingModule], controllers: [MeController], providers: [MeService] })
export class MeModule {}
