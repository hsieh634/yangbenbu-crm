import { Body, Controller, Get, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import {
  careContactCreateSchema,
  followUpCreateSchema,
  followUpListQuerySchema,
  followUpSkipSchema,
  type FollowUpListQuery,
} from '@yangbenbu/shared';
import { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { FollowUpsService } from './follow-ups.service';

const countsQuery = z.object({ assignee: z.enum(['me', 'all']).default('all') });

@Controller('follow-ups')
export class FollowUpsController {
  constructor(private readonly followUps: FollowUpsService) {}

  @Get()
  @RequirePermissions('follow_up:read')
  list(
    @CurrentAuth() auth: AuthContext,
    @Query(new ZodPipe(followUpListQuerySchema)) q: FollowUpListQuery,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.followUps.list(auth, q, meta);
  }

  @Get('counts')
  @RequirePermissions('follow_up:read')
  counts(
    @CurrentAuth() auth: AuthContext,
    @Query(new ZodPipe(countsQuery)) q: z.infer<typeof countsQuery>,
  ) {
    return this.followUps.counts(auth, q.assignee);
  }

  @Post()
  @RequirePermissions('follow_up:write')
  create(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodPipe(followUpCreateSchema)) body: z.output<typeof followUpCreateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.followUps.create(auth, body, meta);
  }

  @Post(':id/contacts')
  @RequirePermissions('follow_up:write')
  contact(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(careContactCreateSchema)) body: z.output<typeof careContactCreateSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.followUps.addContact(auth, id, body, meta);
  }

  @Post(':id/skip')
  @HttpCode(204)
  @RequirePermissions('follow_up:write')
  skip(
    @CurrentAuth() auth: AuthContext,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(followUpSkipSchema)) body: z.output<typeof followUpSkipSchema>,
    @ReqMeta() meta: RequestMeta,
  ) {
    return this.followUps.skip(auth, id, body.reason, meta);
  }
}

@Module({ controllers: [FollowUpsController], providers: [FollowUpsService] })
export class FollowUpsModule {}
