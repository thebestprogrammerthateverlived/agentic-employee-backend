import { Module } from '@nestjs/common';
import { UserService } from './user.service';
import { PrismaService } from '../common/services/prisma.service';

/**
 * User module — Phase 9 foundation for Organizations + staff roles.
 * Provides basic CRUD for the new User model. Does NOT expose controllers yet —
 * this is just the persistence layer. The next phase will wire UserService into
 * AuthModule and build the staff-management UI.
 */
@Module({
  providers: [UserService, PrismaService],
  exports: [UserService],
})
export class UserModule {}
