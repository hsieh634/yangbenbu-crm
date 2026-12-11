import { Global, Module } from '@nestjs/common';
import { ClinicTimeService } from './clinic-time.service';
import { RateLimitService } from './rate-limit.service';
import { PrismaService } from './prisma.service';

@Global()
@Module({
  providers: [PrismaService, ClinicTimeService, RateLimitService],
  exports: [PrismaService, ClinicTimeService, RateLimitService],
})
export class PrismaModule {}
