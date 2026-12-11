import { randomUUID } from 'node:crypto';
import { Module, RequestMethod } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { AuthGuard } from './common/auth.guard';
import { PermissionsGuard } from './common/permissions.guard';
import { PrismaModule } from './common/prisma.module';
import { ProblemDetailsFilter } from './common/problem-details.filter';
import { env } from './config/env';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { HealthController } from './modules/health/health.controller';
import { CarePlansModule } from './modules/care-plans/care-plans.module';
import { ClinicModule } from './modules/clinic/clinic.module';
import { FhirModule } from './modules/fhir/fhir.module';
import { FollowUpsModule } from './modules/follow-ups/follow-ups.module';
import { IntegrationModule } from './modules/integration/integration.module';
import { LineModule } from './modules/line/line.module';
import { MeModule } from './modules/me/me.module';
import { ObservationsModule } from './modules/observations/observations.module';
import { QuestionnairesModule } from './modules/questionnaires/questionnaires.module';
import { ReportsModule } from './modules/reports/reports.module';
import { MedicationsModule } from './modules/medications/medications.module';
import { PackagesModule } from './modules/packages/packages.module';
import { PatientAuthModule } from './modules/patient-auth/patient-auth.module';
import { PatientsModule } from './modules/patients/patients.module';
import { SchedulingModule } from './modules/scheduling/scheduling.module';
import { SmartModule } from './modules/smart/smart.module';
import { StaffModule } from './modules/staff/staff.module';
import { VisitsModule } from './modules/visits/visits.module';

@Module({
  imports: [
    LoggerModule.forRoot({
      // Nest 11 的路由語法：萬用字元需具名（預設的 '*' 會產生警告）
      forRoutes: [{ path: '{*path}', method: RequestMethod.ALL }],
      pinoHttp: {
        level: env().LOG_LEVEL,
        genReqId: (req) => (req.headers['x-request-id'] as string | undefined) ?? randomUUID(),
        // 日誌不得出現 cookie、密碼、身分證等個資
        redact: {
          paths: [
            'req.headers.cookie',
            'req.headers.authorization',
            'res.headers["set-cookie"]',
            '*.password',
            '*.nationalId',
            '*.code',
          ],
          censor: '[REDACTED]',
        },
        transport:
          env().NODE_ENV === 'development'
            ? { target: 'pino-pretty', options: { singleLine: true } }
            : undefined,
      },
    }),
    PrismaModule,
    AuditModule,
    AuthModule,
    ClinicModule,
    PatientsModule,
    PackagesModule,
    SchedulingModule,
    VisitsModule,
    MedicationsModule,
    QuestionnairesModule,
    ObservationsModule,
    CarePlansModule,
    FollowUpsModule,
    ReportsModule,
    PatientAuthModule,
    MeModule,
    LineModule,
    FhirModule,
    IntegrationModule,
    StaffModule,
    SmartModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_FILTER, useClass: ProblemDetailsFilter },
    // 順序重要：先認證，再檢查權限
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
})
export class AppModule {}
