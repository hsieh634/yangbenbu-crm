import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { cleanupDemoVisitorData, withTenant } from '@yangbenbu/db';
import type { CustomRoleItem, MeResponse, RoleCatalog, StaffMember } from '@yangbenbu/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, as, clinicIdBySlug, db, login, startApp, type Caller } from './helpers';

let app: NestFastifyApplication;
let yangbenId: string;
let admin: Caller;
let frontDesk: Caller;
let doctor2: Caller;
let qingheAdmin: Caller;
const ids = { admin: '', frontDesk: '', doctor2: '', reception: '', assistantAdmin: '' };

async function staffId(email: string) {
  return (await db.staff.findUniqueOrThrow({ where: { email } })).id;
}

async function restoreRoles() {
  await db.clinicMembership.update({
    where: { clinicId_staffId: { clinicId: yangbenId, staffId: ids.frontDesk } },
    data: { role: 'FRONT_DESK', customRoleId: null, roleUpdatedAt: null },
  });
  await db.clinicMembership.update({
    where: { clinicId_staffId: { clinicId: yangbenId, staffId: ids.doctor2 } },
    data: { role: 'DOCTOR', customRoleId: null, roleUpdatedAt: null },
  });
  await db.clinicMembership.update({
    where: { clinicId_staffId: { clinicId: yangbenId, staffId: ids.admin } },
    data: { role: 'ADMIN', customRoleId: null, roleUpdatedAt: null },
  });
}

beforeAll(async () => {
  app = await startApp();
  yangbenId = await clinicIdBySlug('demo-yangben');
  ids.admin = await staffId(ACCOUNTS.admin);
  ids.frontDesk = await staffId(ACCOUNTS.frontDesk);
  ids.doctor2 = await staffId(ACCOUNTS.doctor2);
  admin = as(app, await login(app, ACCOUNTS.admin));
  frontDesk = as(app, await login(app, ACCOUNTS.frontDesk));
  doctor2 = as(app, await login(app, ACCOUNTS.doctor2));
  qingheAdmin = as(app, await login(app, ACCOUNTS.adminQinghe));
});

afterAll(async () => {
  await restoreRoles();
  await db.customRole.deleteMany({ where: { clinicId: yangbenId } });
  await app.close();
});

const reception = {
  name: '櫃檯組長',
  description: '櫃檯加上報表，不看完整身分證字號',
  baseRole: 'FRONT_DESK',
  permissions: [
    'board:read',
    'board:update',
    'patient:read',
    'patient:write',
    'patient:read_contact',
    'patient:read_medical',
    'appointment:read',
    'appointment:write',
    'visit:write_services',
    'package:read',
    'package:deduct',
    'package:manage',
    'medication:read',
    'medication:write',
    'questionnaire:assign',
    'report:read',
  ],
};

describe('自訂角色', () => {
  it('角色清單包含 5 種內建角色；只有管理者能管理角色', async () => {
    const res = await admin<RoleCatalog>('GET', '/staff/roles');
    expect(res.status).toBe(200);
    expect(res.body.builtIn.map((r) => r.role)).toEqual([
      'ADMIN',
      'DOCTOR',
      'FRONT_DESK',
      'CLINICAL_ASSISTANT',
      'HEALTH_MANAGER',
    ]);
    expect(res.body.builtIn.find((r) => r.role === 'DOCTOR')?.memberCount).toBe(2);
    expect((await frontDesk('GET', '/staff/roles')).status).toBe(403);
    expect((await frontDesk('POST', '/staff/roles', reception)).status).toBe(403);
  });

  it('臨床判斷與管理類權限不能加給其他職務；管理員工帳號不能放進自訂角色', async () => {
    const clinical = await admin('POST', '/staff/roles', {
      ...reception,
      name: '越權櫃檯',
      permissions: [...reception.permissions, 'visit:write_clinical', 'audit:read'],
    });
    expect(clinical.status).toBe(400);
    expect(clinical.body.code).toBe('PERMISSION_NOT_ALLOWED');
    expect(clinical.body.detail).toBe('以「櫃檯」為基礎的角色不能加上：填寫醫師欄位、檢視稽核紀錄');

    const staffManage = await admin('POST', '/staff/roles', {
      name: '副管理者',
      baseRole: 'ADMIN',
      permissions: ['staff:manage', 'audit:read'],
    });
    expect(staffManage.status).toBe(400);
    expect(staffManage.body.detail).toContain('管理員工帳號');

    const empty = await admin('POST', '/staff/roles', { ...reception, permissions: [] });
    expect(empty.status).toBe(400);
  });

  it('建立後指派給員工：權限立即生效，不需要重新登入', async () => {
    const created = await admin<CustomRoleItem>('POST', '/staff/roles', reception);
    expect(created.status).toBe(201);
    ids.reception = created.body.id;
    expect(created.body.permissions).toContain('report:read');
    expect(created.body.memberCount).toBe(0);

    expect((await admin('POST', '/staff/roles', reception)).body.code).toBe('ROLE_NAME_TAKEN');

    // 指派前：櫃檯看不到報表、看得到完整身分證字號
    expect((await frontDesk('GET', '/reports')).status).toBe(403);
    const assign = await admin('PATCH', `/staff/${ids.frontDesk}/role`, {
      customRoleId: ids.reception,
    });
    expect(assign.status).toBe(204);

    const me = (await frontDesk<MeResponse>('GET', '/auth/me')).body;
    expect(me.role).toBe('FRONT_DESK');
    expect(me.roleName).toBe('櫃檯組長');
    expect(me.permissions).toContain('report:read');
    expect(me.permissions).not.toContain('patient:read_national_id');
    const reports = await frontDesk('GET', '/reports');
    expect(reports.status).toBe(200);
    expect(reports.body.types).toEqual(['operations', 'packages']);

    const list = (await admin<StaffMember[]>('GET', '/staff')).body;
    expect(list.find((s) => s.id === ids.frontDesk)?.customRole).toEqual({
      id: ids.reception,
      name: '櫃檯組長',
    });

    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'staff.role.update', resourceId: ids.frontDesk },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(audit?.metadata).toEqual({ before: '櫃檯', after: '櫃檯組長' });
  });

  it('修改自訂角色後，使用中的員工權限跟著改變', async () => {
    const res = await admin<CustomRoleItem>('PUT', `/staff/roles/${ids.reception}`, {
      ...reception,
      permissions: reception.permissions.filter((p) => p !== 'report:read'),
    });
    expect(res.status).toBe(200);
    expect(res.body.memberCount).toBe(1);
    expect((await frontDesk('GET', '/reports')).status).toBe(403);
    const audit = await withTenant(db, yangbenId, (tx) =>
      tx.auditLog.findFirst({
        where: { action: 'role.custom.update', resourceId: ids.reception },
      }),
    );
    expect(audit?.metadata).toMatchObject({ granted: [], revoked: ['report:read'], members: 1 });
  });

  it('以管理者為基礎的角色：可以拿掉稽核等權限，但不能管理員工', async () => {
    const res = await admin<CustomRoleItem>('POST', '/staff/roles', {
      name: '院務助理',
      baseRole: 'ADMIN',
      permissions: ['board:read', 'patient:read', 'appointment:read', 'report:read'],
    });
    expect(res.status).toBe(201);
    ids.assistantAdmin = res.body.id;
    expect(
      (await admin('PATCH', `/staff/${ids.doctor2}/role`, { customRoleId: ids.assistantAdmin }))
        .status,
    ).toBe(204);
    expect((await doctor2('GET', '/reports')).body.types).toEqual([
      'operations',
      'packages',
      'retention',
      'follow-ups',
    ]);
    expect((await doctor2('GET', '/audit-logs')).status).toBe(403);
    expect((await doctor2('GET', '/staff')).status).toBe(403);
    // 不再是醫師：不能寫醫師欄位
    expect((await doctor2<MeResponse>('GET', '/auth/me')).body.permissions).not.toContain(
      'visit:write_clinical',
    );
  });

  it('不能變更自己的角色；指派內建角色與提升為管理者', async () => {
    const self = await admin('PATCH', `/staff/${ids.admin}/role`, { role: 'DOCTOR' });
    expect(self.status).toBe(400);
    expect(self.body.code).toBe('CANNOT_CHANGE_OWN_ROLE');

    expect((await admin('PATCH', `/staff/${ids.doctor2}/role`, { role: 'ADMIN' })).status).toBe(
      204,
    );
    // 新的管理者可以管理員工，並把原本的管理者改為其他角色（診所仍有一位管理者）
    expect((await doctor2('GET', '/staff')).status).toBe(200);
    expect((await doctor2('PATCH', `/staff/${ids.admin}/role`, { role: 'DOCTOR' })).status).toBe(
      204,
    );
    expect((await admin('GET', '/staff')).status).toBe(403);
    await restoreRoles();
    await db.clinicMembership.update({
      where: { clinicId_staffId: { clinicId: yangbenId, staffId: ids.frontDesk } },
      data: { customRoleId: ids.reception, roleUpdatedAt: new Date() },
    });
  });

  it('使用中的角色不能刪除；別家診所看不到也不能指派', async () => {
    const inUse = await admin('DELETE', `/staff/roles/${ids.reception}`);
    expect(inUse.status).toBe(409);
    expect(inUse.body.code).toBe('ROLE_IN_USE');

    const catalog = (await qingheAdmin<RoleCatalog>('GET', '/staff/roles')).body;
    expect(catalog.custom).toEqual([]);
    expect((await qingheAdmin('PUT', `/staff/roles/${ids.reception}`, reception)).status).toBe(404);
    const doctorId = await staffId(ACCOUNTS.doctor);
    const cross = await qingheAdmin('PATCH', `/staff/${doctorId}/role`, {
      customRoleId: ids.reception,
    });
    expect(cross.status).toBe(400);
    expect(cross.body.code).toBe('ROLE_NOT_FOUND');
    // 不是這家診所的員工
    expect(
      (await qingheAdmin('PATCH', `/staff/${ids.frontDesk}/role`, { role: 'DOCTOR' })).status,
    ).toBe(404);

    // 資料庫層：不能指向別家診所的角色
    const qingheId = await clinicIdBySlug('demo-qinghe');
    await expect(
      db.clinicMembership.update({
        where: { clinicId_staffId: { clinicId: qingheId, staffId: doctorId } },
        data: { customRoleId: ids.reception },
      }),
    ).rejects.toThrow();
  });

  it('沒有「處理追蹤任務」權限的自訂角色不會出現在負責人清單', async () => {
    const health = await staffId(ACCOUNTS.health);
    const before = (await admin('GET', '/staff/assignees')).body as { id: string }[];
    expect(before.map((s) => s.id)).toContain(health);
    const role = await admin<CustomRoleItem>('POST', '/staff/roles', {
      name: '健管助理',
      baseRole: 'HEALTH_MANAGER',
      permissions: ['board:read', 'patient:read', 'follow_up:read'],
    });
    await admin('PATCH', `/staff/${health}/role`, { customRoleId: role.body.id });
    const after = (await admin('GET', '/staff/assignees')).body as { id: string }[];
    expect(after.map((s) => s.id)).not.toContain(health);
    await admin('PATCH', `/staff/${health}/role`, { role: 'HEALTH_MANAGER' });
    expect((await admin('DELETE', `/staff/roles/${role.body.id}`)).status).toBe(204);
  });

  it('示範站：角色變更 60 分鐘後還原，沒人使用的自訂角色 24 小時後刪除', async () => {
    const soon = await cleanupDemoVisitorData(db, yangbenId, new Date(Date.now() + 30 * 60_000));
    expect(soon.resetRoles).toBe(0);
    const later = await cleanupDemoVisitorData(db, yangbenId, new Date(Date.now() + 61 * 60_000));
    expect(later.resetRoles).toBeGreaterThanOrEqual(1);
    const m = await db.clinicMembership.findUniqueOrThrow({
      where: { clinicId_staffId: { clinicId: yangbenId, staffId: ids.frontDesk } },
    });
    expect(m).toMatchObject({ role: 'FRONT_DESK', customRoleId: null, roleUpdatedAt: null });

    const nextDay = await cleanupDemoVisitorData(
      db,
      yangbenId,
      new Date(Date.now() + 25 * 3_600_000),
    );
    expect(nextDay.removedCustomRoles).toBeGreaterThanOrEqual(2);
    expect(await db.customRole.count({ where: { clinicId: yangbenId } })).toBe(0);
  });
});
