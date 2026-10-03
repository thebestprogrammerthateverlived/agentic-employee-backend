import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';

@Injectable()
export class StaffRoleService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * List all roles for a business (includes default roles seeded on business creation).
   */
  async listRoles(businessId: string) {
    return this.prisma.staffRole.findMany({
      where: { businessId },
      include: {
        _count: {
          select: { staff: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Get a single role by ID (business-scoped).
   */
  async getRole(businessId: string, roleId: string) {
    const role = await this.prisma.staffRole.findUnique({
      where: { id: roleId },
      include: {
        _count: {
          select: { staff: true },
        },
      },
    });

    if (!role || role.businessId !== businessId) {
      throw new NotFoundException('Role not found');
    }

    return role;
  }

  /**
   * Create a custom role for the business.
   */
  async createRole(businessId: string, dto: CreateRoleDto) {
    // Check for duplicate role name
    const existing = await this.prisma.staffRole.findUnique({
      where: {
        businessId_name: {
          businessId,
          name: dto.name,
        },
      },
    });

    if (existing) {
      throw new ConflictException(
        `A role named "${dto.name}" already exists for this business`,
      );
    }

    return this.prisma.staffRole.create({
      data: {
        businessId,
        name: dto.name,
        description: dto.description,
        permissions: dto.permissions,
      },
    });
  }

  /**
   * Update an existing role.
   */
  async updateRole(businessId: string, roleId: string, dto: UpdateRoleDto) {
    // Verify role belongs to business
    const role = await this.prisma.staffRole.findUnique({
      where: { id: roleId },
    });

    if (!role || role.businessId !== businessId) {
      throw new NotFoundException('Role not found');
    }

    // If changing name, check for conflicts
    if (dto.name && dto.name !== role.name) {
      const existing = await this.prisma.staffRole.findUnique({
        where: {
          businessId_name: {
            businessId,
            name: dto.name,
          },
        },
      });

      if (existing) {
        throw new ConflictException(
          `A role named "${dto.name}" already exists for this business`,
        );
      }
    }

    return this.prisma.staffRole.update({
      where: { id: roleId },
      data: {
        ...(dto.name && { name: dto.name }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.permissions && { permissions: dto.permissions }),
      },
    });
  }

  /**
   * Delete a role (only if no staff members are assigned to it).
   */
  async deleteRole(businessId: string, roleId: string): Promise<void> {
    // Verify role belongs to business
    const role = await this.prisma.staffRole.findUnique({
      where: { id: roleId },
    });

    if (!role || role.businessId !== businessId) {
      throw new NotFoundException('Role not found');
    }

    // Check if any staff are using this role
    const staffCount = await this.prisma.businessStaff.count({
      where: { businessId, roleId, revokedAt: null },
    });

    if (staffCount > 0) {
      throw new BadRequestException(
        'Cannot delete role with active staff members. Reassign them first.',
      );
    }

    await this.prisma.staffRole.delete({ where: { id: roleId } });
  }

  /**
   * Seed default roles for a new business. Called during business registration.
   * Idempotent — only creates roles if none exist yet.
   */
  async seedDefaultRoles(businessId: string): Promise<void> {
    const exists = await this.prisma.staffRole.count({ where: { businessId } });
    if (exists > 0) return;

    await this.prisma.staffRole.createMany({
      data: [
        {
          businessId,
          name: 'Owner',
          description: 'Full access to all business features',
          permissions: ['*'],
        },
        {
          businessId,
          name: 'Staff',
          description: 'Basic access to inventory, orders, and conversations',
          permissions: [
            'inventory:read',
            'orders:read',
            'orders:update',
            'conversations:read',
            'conversations:reply',
          ],
        },
      ],
    });
  }
}
