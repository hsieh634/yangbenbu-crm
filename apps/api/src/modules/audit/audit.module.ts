import { Global, Module } from '@nestjs/common';
import { AlertNotifyController } from './alert-notify.controller';
import { AuditController } from './audit.controller';
import { AuditService } from './audit.service';
import { SecurityAlertsController } from './security-alerts.controller';

@Global()
@Module({
  controllers: [AuditController, SecurityAlertsController, AlertNotifyController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
