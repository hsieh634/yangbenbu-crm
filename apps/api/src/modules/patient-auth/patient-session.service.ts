import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { PatientSession } from '@yangbenbu/db';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { PrismaService } from '../../common/prisma.service';
import { env } from '../../config/env';

export const PATIENT_COOKIE = 'yb_patient';
/** 病患端每次從 LINE 開啟都會重新以 ID token 登入，Session 不需要很長 */
const ABSOLUTE_MS = 7 * 86_400_000;
const IDLE_MS = 2 * 86_400_000;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * 病患端 Session：與員工 Session 不同的 cookie、不同的資料表，
 * 員工 API 不認病患 Session，病患 API 也不認員工 Session。
 */
@Injectable()
export class PatientSessionService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    reply: FastifyReply,
    data: {
      clinicId: string;
      lineUserId: string;
      displayName: string | null;
      patientId: string | null;
    },
  ): Promise<PatientSession> {
    const token = randomBytes(32).toString('base64url');
    const session = await this.prisma.patientSession.create({
      data: { id: hash(token), ...data, expiresAt: new Date(Date.now() + ABSOLUTE_MS) },
    });
    void reply.setCookie(PATIENT_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: env().COOKIE_SECURE,
      path: '/',
      maxAge: ABSOLUTE_MS / 1000,
    });
    return session;
  }

  async resolve(req: FastifyRequest): Promise<PatientSession | null> {
    const token = req.cookies?.[PATIENT_COOKIE];
    if (!token) return null;
    const s = await this.prisma.patientSession.findUnique({ where: { id: hash(token) } });
    if (!s || s.revokedAt) return null;
    const now = Date.now();
    if (s.expiresAt.getTime() <= now || now - s.lastSeenAt.getTime() > IDLE_MS) return null;
    if (now - s.lastSeenAt.getTime() > 60_000) {
      await this.prisma.patientSession.update({
        where: { id: s.id },
        data: { lastSeenAt: new Date(now) },
      });
    }
    return s;
  }

  async revoke(id: string) {
    await this.prisma.patientSession.updateMany({
      where: { id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /** 解除綁定時，該 LINE 帳號的所有病患 Session 一併登出 */
  async revokeForLineUser(clinicId: string, lineUserId: string) {
    await this.prisma.patientSession.updateMany({
      where: { clinicId, lineUserId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  clearCookie(reply: FastifyReply) {
    void reply.clearCookie(PATIENT_COOKIE, { path: '/' });
  }
}
