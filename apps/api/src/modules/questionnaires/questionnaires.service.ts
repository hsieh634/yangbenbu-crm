import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { decryptField, encryptField, type Prisma, type QuestionnaireTemplate } from '@yangbenbu/db';
import {
  maskName,
  questionnaireDefinitionSchema,
  scoreQuestionnaire,
  validateAnswers,
  type Answers,
  type KioskContext,
  type QuestionnaireDefinition,
  type QuestionnaireResponseDetail,
  type QuestionnaireResponseItem,
  type QuestionnaireTemplateItem,
  type ResponseReceipt,
  type ScoreResult,
  type responseCreateSchema,
  type templateUpsertSchema,
} from '@yangbenbu/shared';
import type { z } from 'zod';
import type { AuthContext, RequestMeta } from '../../common/auth-context';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import { findPatientOrThrow } from '../patients/patients.service';

function toTemplateItem(t: QuestionnaireTemplate): QuestionnaireTemplateItem {
  const definition = t.definition as unknown as QuestionnaireDefinition;
  return {
    id: t.id,
    code: t.code,
    name: t.name,
    description: t.description,
    version: t.version,
    isBuiltIn: t.isBuiltIn,
    isActive: t.isActive,
    questionCount: definition.questions.length,
    scoringMethod: definition.scoring.method,
    definition,
  };
}

/**
 * 問卷：範本管理、現場平板填寫、結果檢視。
 *
 * 平板填寫由櫃檯或健管師「發放」（questionnaire:assign），但送出後只回傳收據；
 * 結果（體質判定、各面向分數）只有 health:read 的角色看得到。答案加密儲存。
 */
@Injectable()
export class QuestionnairesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async templates(
    auth: AuthContext,
    includeInactive: boolean,
  ): Promise<QuestionnaireTemplateItem[]> {
    const rows = await this.prisma.tenant(auth.clinicId, (tx) =>
      tx.questionnaireTemplate.findMany({
        where: includeInactive ? {} : { isActive: true },
        orderBy: [{ isBuiltIn: 'desc' }, { createdAt: 'asc' }],
      }),
    );
    return rows.map(toTemplateItem);
  }

  async createTemplate(
    auth: AuthContext,
    input: z.output<typeof templateUpsertSchema>,
    meta: RequestMeta,
  ) {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      if (await tx.questionnaireTemplate.findFirst({ where: { code: input.code } })) {
        throw new ConflictException({
          code: 'DUPLICATE_CODE',
          message: `代碼 ${input.code} 已被使用`,
        });
      }
      const t = await tx.questionnaireTemplate.create({
        data: {
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          definition: input.definition as unknown as Prisma.InputJsonValue,
          isActive: input.isActive,
        },
      });
      await this.audit.log(tx, auth, meta, 'settings.questionnaire.create', {
        resourceType: 'QuestionnaireTemplate',
        resourceId: t.id,
        metadata: { code: t.code, questions: input.definition.questions.length },
      });
      return toTemplateItem(t);
    });
  }

  /** 修改範本：版本號 +1。內建範本不能修改（可複製後再改） */
  async updateTemplate(
    auth: AuthContext,
    id: string,
    input: z.output<typeof templateUpsertSchema>,
    meta: RequestMeta,
  ) {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const t = await tx.questionnaireTemplate.findFirst({ where: { id } });
      if (!t) throw new NotFoundException();
      if (t.isBuiltIn) {
        throw new ForbiddenException({
          code: 'BUILT_IN_TEMPLATE',
          message: '內建範本不能修改，請複製後再編輯',
        });
      }
      if (
        input.code !== t.code &&
        (await tx.questionnaireTemplate.findFirst({ where: { code: input.code } }))
      ) {
        throw new ConflictException({
          code: 'DUPLICATE_CODE',
          message: `代碼 ${input.code} 已被使用`,
        });
      }
      const definitionChanged = JSON.stringify(t.definition) !== JSON.stringify(input.definition);
      const updated = await tx.questionnaireTemplate.update({
        where: { id },
        data: {
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          definition: input.definition as unknown as Prisma.InputJsonValue,
          isActive: input.isActive,
          version: definitionChanged ? t.version + 1 : t.version,
        },
      });
      await this.audit.log(tx, auth, meta, 'settings.questionnaire.update', {
        resourceType: 'QuestionnaireTemplate',
        resourceId: id,
        metadata: { version: updated.version, definitionChanged },
      });
      return toTemplateItem(updated);
    });
  }

  private async activeTemplate(tx: Prisma.TransactionClient, templateId: string) {
    const t = await tx.questionnaireTemplate.findFirst({
      where: { id: templateId, isActive: true },
    });
    if (!t)
      throw new NotFoundException({
        code: 'TEMPLATE_NOT_FOUND',
        message: '找不到問卷或問卷已停用',
      });
    return t;
  }

  /** 平板填寫畫面：只給遮罩後的姓名與題目，不帶出其他個資 */
  async kiosk(
    auth: AuthContext,
    patientId: string,
    templateId: string,
    meta: RequestMeta,
  ): Promise<KioskContext> {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      const p = await findPatientOrThrow(tx, patientId);
      const t = await this.activeTemplate(tx, templateId);
      await this.audit.log(tx, auth, meta, 'questionnaire.kiosk.open', {
        resourceType: 'QuestionnaireTemplate',
        resourceId: t.id,
        patientId,
      });
      return {
        patient: { id: p.id, displayName: maskName(p.name) },
        template: {
          id: t.id,
          name: t.name,
          definition: t.definition as unknown as QuestionnaireDefinition,
        },
      };
    });
  }

  async submit(
    auth: AuthContext,
    patientId: string,
    input: z.output<typeof responseCreateSchema>,
    meta: RequestMeta,
  ): Promise<ResponseReceipt> {
    return this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      const t = await this.activeTemplate(tx, input.templateId);
      const definition = questionnaireDefinitionSchema.parse(t.definition);
      const { answers, issues } = validateAnswers(definition, input.answers);
      if (issues.length) {
        throw new BadRequestException({
          code: 'INVALID_ANSWERS',
          message: '有題目尚未完成或答案不正確',
          errors: issues.map((i) => ({ path: i.questionId, message: i.message })),
        });
      }
      if (
        input.visitId &&
        !(await tx.visit.findFirst({ where: { id: input.visitId, patientId } }))
      ) {
        throw new NotFoundException({
          code: 'VISIT_NOT_FOUND',
          message: '找不到這位病患的這筆就診',
        });
      }
      const result = scoreQuestionnaire(definition, answers);
      const r = await tx.questionnaireResponse.create({
        data: {
          patientId,
          templateId: t.id,
          templateVersion: t.version,
          definitionSnapshot: t.definition as Prisma.InputJsonValue,
          answersEnc: encryptField(JSON.stringify(answers)),
          result: result as unknown as Prisma.InputJsonValue,
          summary: result.summary,
          source: input.source,
          visitId: input.visitId ?? null,
          filledById: auth.staffId,
        },
      });
      await this.audit.log(tx, auth, meta, 'questionnaire.submit', {
        resourceType: 'QuestionnaireResponse',
        resourceId: r.id,
        patientId,
        metadata: { template: t.code, version: t.version, source: input.source },
      });
      return { id: r.id, submittedAt: r.submittedAt.toISOString() };
    });
  }

  private async staffMap(ids: (string | null)[]) {
    const unique = [...new Set(ids.filter((v): v is string => !!v))];
    const rows = await this.prisma.staff.findMany({
      where: { id: { in: unique } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((s) => [s.id, s]));
  }

  async list(
    auth: AuthContext,
    patientId: string,
    meta: RequestMeta,
  ): Promise<QuestionnaireResponseItem[]> {
    const rows = await this.prisma.tenant(auth.clinicId, async (tx) => {
      await findPatientOrThrow(tx, patientId);
      const rows = await tx.questionnaireResponse.findMany({
        where: { patientId },
        include: { template: { select: { id: true, code: true, name: true } } },
        orderBy: { submittedAt: 'desc' },
        take: 100,
      });
      await this.audit.log(tx, auth, meta, 'questionnaire.list', {
        resourceType: 'QuestionnaireResponse',
        patientId,
        metadata: { returned: rows.length },
      });
      return rows;
    });
    const staff = await this.staffMap(rows.map((r) => r.filledById));
    return rows.map((r) => ({
      id: r.id,
      template: r.template,
      templateVersion: r.templateVersion,
      submittedAt: r.submittedAt.toISOString(),
      source: r.source,
      filledBy: r.filledById ? (staff.get(r.filledById) ?? null) : null,
      result: r.result as unknown as ScoreResult,
    }));
  }

  async get(
    auth: AuthContext,
    id: string,
    meta: RequestMeta,
  ): Promise<QuestionnaireResponseDetail> {
    const r = await this.prisma.tenant(auth.clinicId, async (tx) => {
      const r = await tx.questionnaireResponse.findFirst({
        where: { id },
        include: { template: { select: { id: true, code: true, name: true } } },
      });
      if (!r)
        throw new NotFoundException({ code: 'RESPONSE_NOT_FOUND', message: '找不到這份問卷' });
      await this.audit.log(tx, auth, meta, 'questionnaire.read', {
        resourceType: 'QuestionnaireResponse',
        resourceId: r.id,
        patientId: r.patientId,
      });
      return r;
    });
    const staff = await this.staffMap([r.filledById]);
    return {
      id: r.id,
      template: r.template,
      templateVersion: r.templateVersion,
      submittedAt: r.submittedAt.toISOString(),
      source: r.source,
      filledBy: r.filledById ? (staff.get(r.filledById) ?? null) : null,
      result: r.result as unknown as ScoreResult,
      definition: r.definitionSnapshot as unknown as QuestionnaireDefinition,
      answers: JSON.parse(decryptField(r.answersEnc)) as Answers,
    };
  }
}
