import { Global, Module } from '@nestjs/common';

import { EmailService } from './services/email.service';
import { EncryptionService } from './services/encryption.service';
import { PrismaService } from './services/prisma.service';
import { RedisService } from './services/redis.service';

@Global()
@Module({
  providers: [PrismaService, RedisService, EncryptionService, EmailService],
  exports: [PrismaService, RedisService, EncryptionService, EmailService],
})
export class CommonModule {}
