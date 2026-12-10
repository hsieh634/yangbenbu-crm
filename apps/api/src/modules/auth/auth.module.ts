import { Global, Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { ApiKeyService } from './api-key.service';
import { AuthService } from './auth.service';
import { SessionService } from './session.service';

@Global()
@Module({
  controllers: [AuthController],
  providers: [AuthService, SessionService, ApiKeyService],
  exports: [SessionService, ApiKeyService],
})
export class AuthModule {}
