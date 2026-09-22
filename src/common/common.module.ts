import { Global, Module } from '@nestjs/common';

import { EmailService } from './services/email.service';
import { EncryptionService } from './services/encryption.service';
import { OnboardingStateMachineService } from './services/onboarding-state-machine.service';
import { PrismaService } from './services/prisma.service';
import { RedisService } from './services/redis.service';

@Global()
@Module({
  providers: [PrismaService, RedisService, EncryptionService, EmailService, OnboardingStateMachineService],
  exports: [PrismaService, RedisService, EncryptionService, EmailService, OnboardingStateMachineService],
})
export class CommonModule {}
