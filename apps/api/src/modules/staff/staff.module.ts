import { Module } from '@nestjs/common';
import { RolesService } from './roles.service';
import { StaffController } from './staff.controller';

@Module({ controllers: [StaffController], providers: [RolesService] })
export class StaffModule {}
