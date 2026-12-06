import { Controller, ForbiddenException, Get } from '@nestjs/common';
import { hasPermission, type StaffMember, type StaffRef } from '@yangbenbu/shared';
import type { AuthContext } from '../../common/auth-context';
import { CurrentAuth, RequirePermissions } from '../../common/decorators';
import { PrismaService } from '../../common/prisma.service';

@Controller('staff')
export class StaffController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @RequirePermissions('staff:manage')
  async list(@CurrentAuth() auth: AuthContext): Promise<StaffMember[]> {
    const rows = await this.prisma.clinicMembership.findMany({
      where: { clinicId: auth.clinicId },
      include: { staff: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((m) => ({
      id: m.staff.id,
      name: m.staff.name,
      email: m.staff.email,
      role: m.role,
      mfaEnabled: m.staff.totpEnabled,
      isActive: m.isActive && m.staff.isActive,
      lastLoginAt: m.staff.lastLoginAt?.toISOString() ?? null,
    }));
  }

  /**
   * 可以負責追蹤任務的人員（健康管理師、管理者）：開立調理方案、建立追蹤任務時選擇負責人。
   * 只回傳姓名，不含 Email 等帳號資料。
   */
  @Get('assignees')
  async assignees(@CurrentAuth() auth: AuthContext): Promise<StaffRef[]> {
    if (!auth.permissions.has('care_plan:write') && !auth.permissions.has('follow_up:write')) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: '您的角色沒有執行此操作的權限' });
    }
    const rows = await this.prisma.clinicMembership.findMany({
      where: { clinicId: auth.clinicId, isActive: true, staff: { isActive: true } },
      include: { staff: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.filter((m) => hasPermission(m.role, 'follow_up:write')).map((m) => m.staff);
  }
}
