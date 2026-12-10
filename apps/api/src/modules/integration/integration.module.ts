import { Module } from '@nestjs/common';
import { FhirModule } from '../fhir/fhir.module';
import { ImportsService } from './imports.service';
import { IntegrationController } from './integration.controller';

@Module({
  imports: [FhirModule],
  controllers: [IntegrationController],
  providers: [ImportsService],
})
export class IntegrationModule {}
