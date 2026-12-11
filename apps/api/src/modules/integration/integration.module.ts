import { Module } from '@nestjs/common';
import { FhirModule } from '../fhir/fhir.module';
import { ImportsService } from './imports.service';
import { RecordImportsService } from './record-imports.service';
import { IntegrationController } from './integration.controller';

@Module({
  imports: [FhirModule],
  controllers: [IntegrationController],
  providers: [ImportsService, RecordImportsService],
})
export class IntegrationModule {}
