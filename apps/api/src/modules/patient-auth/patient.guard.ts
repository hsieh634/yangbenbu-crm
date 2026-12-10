import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { PrismaService } from '../../common/prisma.service';
import { PatientSessionService } from './patient-session.service';

export interface PatientAuth {
  sessionId: string;
  clinicId: string;
  lineUserId: string;
  displayName: string | null;
  /** 尚未綁定時為 null */
  patientId: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    patientAuth?: PatientAuth;
  }
}

export const ALLOW_UNBOUND = 'yb:allow-unbound';
/** 尚未綁定病患資料也可以呼叫（綁定流程本身） */
export const AllowUnbound = () => SetMetadata(ALLOW_UNBOUND, true);

export const CurrentPatient = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): PatientAuth => {
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();
    if (!req.patientAuth) throw new UnauthorizedException();
    return req.patientAuth;
  },
);

/** 已綁定的病患（服務層取得 patientId 的唯一方式：來自 Session，不信任前端傳入） */
export function boundPatientId(p: PatientAuth): string {
  if (!p.patientId)
    throw new ForbiddenException({ code: 'NOT_BOUND', message: '請先綁定病患資料' });
  return p.patientId;
}

/**
 * 病患端守衛：驗證病患 Session，並確認 LINE 綁定仍然有效
 * （櫃檯解除綁定後，該 LINE 帳號立即無法再看到病患資料）。
 */
@Injectable()
export class PatientGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: PatientSessionService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();
    const s = await this.sessions.resolve(req);
    if (!s)
      throw new UnauthorizedException({
        code: 'PATIENT_UNAUTHENTICATED',
        message: '請從 LINE 重新開啟',
      });

    const patientId = s.patientId;
    if (patientId) {
      const active = await this.prisma.tenant(s.clinicId, (tx) =>
        tx.lineBinding.findFirst({
          where: { lineUserId: s.lineUserId, patientId, unboundAt: null },
          select: { id: true },
        }),
      );
      if (!active) {
        await this.sessions.revoke(s.id);
        throw new UnauthorizedException({
          code: 'BINDING_REVOKED',
          message: '綁定已解除，請重新綁定',
        });
      }
    }
    const allowUnbound = this.reflector.getAllAndOverride<boolean>(ALLOW_UNBOUND, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!patientId && !allowUnbound) {
      throw new ForbiddenException({ code: 'NOT_BOUND', message: '請先綁定病患資料' });
    }
    req.patientAuth = {
      sessionId: s.id,
      clinicId: s.clinicId,
      lineUserId: s.lineUserId,
      displayName: s.displayName,
      patientId,
    };
    return true;
  }
}
