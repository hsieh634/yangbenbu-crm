import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import {
  type CustomRoleItem,
  customRoleInputSchema,
  type RoleCatalog,
  type StaffMember,
  type StaffRef,
  type StaffRoleUpdate,
  staffRoleUpdateSchema,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { CurrentAuth, ReqMeta, RequirePermissions } from '../../common/decorators';
import { CUSTOM_ROLE_SELECT, membershipHas } from '../../common/membership-permissions';
import { PrismaService } from '../../common/prisma.service';
import { UuidPipe } from '../../common/uuid.pipe';
import { ZodPipe } from '../../common/zod-validation.pipe';
import { RolesService } from './roles.service';

type RoleBody = z.output<typeof customRoleInputSchema>;

@Controller('staff')
export class StaffController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly roles: RolesService,
  ) {}

  @Get()
  @RequirePermissions('staff:manage')
  async list(@CurrentAuth() auth: AuthContext): Promise<StaffMember[]> {
    const rows = await this.prisma.clinicMembership.findMany({
      where: { clinicId: auth.clinicId },
      include: { staff: true, ...CUSTOM_ROLE_SELECT },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((m) => ({
      id: m.staff.id,
      name: m.staff.name,
      email: m.staff.email,
      role: m.role,
      customRole: m.customRole ? { id: m.customRole.id, name: m.customRole.name } : null,
      mfaEnabled: m.staff.totpEnabled,
      isActive: m.isActive && m.staff.isActive,
      lastLoginAt: m.staff.lastLoginAt?.toISOString() ?? null,
    }));
  }

  /**
   * 可以負責追蹤任務的人員（具「處理追蹤任務」權限）：開立調理方案、建立追蹤任務時選擇負責人。
   * 只回傳姓名，不含 Email 等帳號資料。
   */
  @Get('assignees')
  async assignees(@CurrentAuth() auth: AuthContext): Promise<StaffRef[]> {
    if (!auth.permissions.has('care_plan:write') && !auth.permissions.has('follow_up:write')) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '您的角色沒有執行此操作的權限' });
    }
    const rows = await this.prisma.clinicMembership.findMany({
      where: { clinicId: auth.clinicId, isActive: true, staff: { isActive: true } },
      include: { staff: { select: { id: true, name: true } }, ...CUSTOM_ROLE_SELECT },
      orderBy: { createdAt: 'asc' },
    });
    return rows.filter((m) => membershipHas(m, 'follow_up:write')).map((m) => m.staff);
  }

  @Patch(':id/role')
  @HttpCode(204)
  @RequirePermissions('staff:manage')
  async assignRole(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(staffRoleUpdateSchema)) body: StaffRoleUpdate,
  ): Promise<void> {
    await this.roles.assign(auth, id, body, meta);
  }

  @Get('roles')
  @RequirePermissions('staff:manage')
  catalog(@CurrentAuth() auth: AuthContext): Promise<RoleCatalog> {
    return this.roles.catalog(auth.clinicId);
  }

  @Post('roles')
  @RequirePermissions('staff:manage')
  createRole(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Body(new ZodPipe(customRoleInputSchema)) body: RoleBody,
  ): Promise<CustomRoleItem> {
    return this.roles.create(auth, body, meta);
  }

  @Put('roles/:id')
  @RequirePermissions('staff:manage')
  updateRole(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
    @Body(new ZodPipe(customRoleInputSchema)) body: RoleBody,
  ): Promise<CustomRoleItem> {
    return this.roles.update(auth, id, body, meta);
  }

  @Delete('roles/:id')
  @HttpCode(204)
  @RequirePermissions('staff:manage')
  async deleteRole(
    @CurrentAuth() auth: AuthContext,
    @ReqMeta() meta: RequestMeta,
    @Param('id', UuidPipe) id: string,
  ): Promise<void> {
    await this.roles.remove(auth, id, meta);
  }
}
