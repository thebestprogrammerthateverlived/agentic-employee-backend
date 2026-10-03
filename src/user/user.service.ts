import { Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';

/**
 * User service — basic CRUD for the new User-based account model (Phase 9).
 * Handles user creation, lookup, password updates, and token-version bumps for
 * logout-everywhere. Does NOT handle auth logic (that stays in AuthService) —
 * this is just the persistence layer.
 */
@Injectable()
export class UserService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Create a new User. Throws ConflictException if email or phone already exists.
   */
  async createUser(data: {
    email: string;
    passwordHash: string;
    phone?: string;
    firstName?: string;
    lastName?: string;
  }) {
    // Check for existing email
    const existingEmail = await this.prisma.user.findUnique({
      where: { email: data.email },
    });
    if (existingEmail) {
      throw new ConflictException('Email already in use');
    }

    // Check for existing phone (if provided)
    if (data.phone) {
      const existingPhone = await this.prisma.user.findUnique({
        where: { phone: data.phone },
      });
      if (existingPhone) {
        throw new ConflictException('Phone number already in use');
      }
    }

    return this.prisma.user.create({
      data: {
        email: data.email,
        passwordHash: data.passwordHash,
        phone: data.phone,
        firstName: data.firstName,
        lastName: data.lastName,
      },
    });
  }

  /**
   * Find user by email. Returns null if not found.
   */
  async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email },
    });
  }

  /**
   * Find user by ID. Returns null if not found.
   */
  async findById(id: string) {
    return this.prisma.user.findUnique({
      where: { id },
    });
  }

  /**
   * Update user password. Throws NotFoundException if user doesn't exist.
   */
  async updatePassword(userId: string, newPasswordHash: string) {
    try {
      return await this.prisma.user.update({
        where: { id: userId },
        data: { passwordHash: newPasswordHash },
      });
    } catch (err) {
      throw new NotFoundException(`User ${userId} not found`);
    }
  }

  /**
   * Bump tokenVersion to invalidate all outstanding JWTs (logout-everywhere).
   * Used on password reset / security events. Throws NotFoundException if user
   * doesn't exist.
   */
  async bumpTokenVersion(userId: string) {
    try {
      return await this.prisma.user.update({
        where: { id: userId },
        data: { tokenVersion: { increment: 1 } },
      });
    } catch (err) {
      throw new NotFoundException(`User ${userId} not found`);
    }
  }

  /**
   * Enable TOTP for a user. Sets totpSecret and flips totpEnabled to true.
   * Throws NotFoundException if user doesn't exist.
   */
  async enableTotp(userId: string, totpSecret: string) {
    try {
      return await this.prisma.user.update({
        where: { id: userId },
        data: {
          totpSecret,
          totpEnabled: true,
        },
      });
    } catch (err) {
      throw new NotFoundException(`User ${userId} not found`);
    }
  }

  /**
   * Disable TOTP for a user. Clears totpSecret and flips totpEnabled to false.
   * Throws NotFoundException if user doesn't exist.
   */
  async disableTotp(userId: string) {
    try {
      return await this.prisma.user.update({
        where: { id: userId },
        data: {
          totpSecret: null,
          totpEnabled: false,
        },
      });
    } catch (err) {
      throw new NotFoundException(`User ${userId} not found`);
    }
  }

  /**
   * Update user profile (firstName, lastName, phone).
   * Throws NotFoundException if user doesn't exist.
   * Throws ConflictException if phone is already in use by another user.
   */
  async updateProfile(
    userId: string,
    data: {
      firstName?: string;
      lastName?: string;
      phone?: string;
    },
  ) {
    // If updating phone, check it's not already in use
    if (data.phone) {
      const existingPhone = await this.prisma.user.findUnique({
        where: { phone: data.phone },
      });
      if (existingPhone && existingPhone.id !== userId) {
        throw new ConflictException('Phone number already in use');
      }
    }

    try {
      return await this.prisma.user.update({
        where: { id: userId },
        data,
      });
    } catch (err) {
      throw new NotFoundException(`User ${userId} not found`);
    }
  }
}
