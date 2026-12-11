import { Module } from '@nestjs/common';
import { BulkExportService } from './bulk-export.service';
import { FhirController } from './fhir.controller';
import { FhirService } from './fhir.service';

@Module({
  controllers: [FhirController],
  providers: [FhirService, BulkExportService],
  exports: [FhirService, BulkExportService],
})
export class FhirModule {}
