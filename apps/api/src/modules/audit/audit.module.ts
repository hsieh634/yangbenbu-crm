import { Global, Module } from '@nestjs/common';
import { AuditController } from './audit.controller';
import { AuditService } from './audit.service';
import { SecurityAlertsController } from './security-alerts.controller';

@Global()
@Module({
  controllers: [AuditController, SecurityAlertsController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
