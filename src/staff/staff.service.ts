import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';

import { EnvConfig } from '../common/config/env.config';
import { EmailService } from '../common/services/email.service';
import { PrismaService } from '../common/services/prisma.service';
import { InviteStaffDto } from './dto/invite-staff.dto';

@Injectable()
export class StaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  /**
   * List all staff members for a business (excludes revoked members).
   */
  async listStaff(businessId: string) {
    return this.prisma.businessStaff.findMany({
      where: { businessId, revokedAt: null },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        },
        role: {
          select: {
            id: true,
            name: true,
            description: true,
            permissions: true,
          },
        },
      },
      orderBy: { invitedAt: 'asc' },
    });
  }

  /**
   * Get a single staff member by ID (business-scoped).
   */
  async getStaffMember(businessId: string, staffId: string) {
    const staff = await this.prisma.businessStaff.findUnique({
      where: { id: staffId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        },
        role: {
          select: {
            id: true,
            name: true,
            description: true,
            permissions: true,
          },
        },
      },
    });

    if (!staff || staff.businessId !== businessId) {
      throw new NotFoundException('Staff member not found');
    }

    return staff;
  }

  /**
   * Invite a new staff member by email. Sends an invitation link to the email.
   */
  async inviteStaff(
    businessId: string,
    invitedByUserId: string,
    dto: InviteStaffDto,
  ) {
    // Check if user is already a staff member
    const existingUser = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (existingUser) {
      const existingStaff = await this.prisma.businessStaff.findUnique({
        where: {
          userId_businessId: {
            userId: existingUser.id,
            businessId,
          },
        },
      });

      if (existingStaff && !existingStaff.revokedAt) {
        throw new ConflictException(
          'This user is already a staff member of this business',
        );
      }
    }

    // Check if there's already a pending invite for this email
    const pendingInvite = await this.prisma.staffInvite.findFirst({
      where: {
        businessId,
        email: dto.email,
        acceptedAt: null,
        expiresAt: { gt: new Date() },
      },
    });

    if (pendingInvite) {
      throw new ConflictException(
        'An invitation has already been sent to this email',
      );
    }

    // If roleId is provided, verify it belongs to this business
    if (dto.roleId) {
      const role = await this.prisma.staffRole.findUnique({
        where: { id: dto.roleId },
      });

      if (!role || role.businessId !== businessId) {
        throw new BadRequestException('Invalid role');
      }
    }

    // Generate secure random token (32 bytes = 64 hex chars)
    const token = randomBytes(32).toString('hex');

    // Create invitation with 7-day expiry
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    const invite = await this.prisma.staffInvite.create({
      data: {
        businessId,
        email: dto.email,
        roleId: dto.roleId,
        permissions: dto.permissions ?? [],
        invitedByUserId,
        token,
        expiresAt,
      },
      include: {
        business: {
          select: {
            businessName: true,
          },
        },
        invitedBy: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
    });

    // Send invitation email
    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const inviteLink = `${frontendUrl}/invite/${token}`;
    const inviterName =
      invite.invitedBy.firstName || invite.invitedBy.lastName
        ? `${invite.invitedBy.firstName ?? ''} ${invite.invitedBy.lastName ?? ''}`.trim()
        : invite.invitedBy.email;

    await this.email.sendMail({
      to: dto.email,
      subject: `You've been invited to join ${invite.business.businessName}`,
      text: `Hello,

${inviterName} has invited you to join their team at ${invite.business.businessName}.

Click the link below to accept the invitation:
${inviteLink}

This invitation expires in 7 days.

If you don't recognize this invitation, you can safely ignore this email.`,
      html: `
        <h2>You've been invited!</h2>
        <p>${inviterName} has invited you to join their team at <strong>${invite.business.businessName}</strong>.</p>
        <p><a href="${inviteLink}" style="display: inline-block; padding: 12px 24px; background-color: #7c3aed; color: white; text-decoration: none; border-radius: 6px;">Accept Invitation</a></p>
        <p style="color: #666; font-size: 14px;">This invitation expires in 7 days.</p>
        <p style="color: #999; font-size: 12px;">If you don't recognize this invitation, you can safely ignore this email.</p>
      `,
    });

    return {
      id: invite.id,
      email: invite.email,
      token: invite.token,
      expiresAt: invite.expiresAt,
      createdAt: invite.createdAt,
    };
  }

  /**
   * Accept an invitation. Creates or updates the BusinessStaff row.
   */
  async acceptInvite(token: string, userId: string) {
    // Find the invite
    const invite = await this.prisma.staffInvite.findUnique({
      where: { token },
    });

    if (!invite) {
      throw new NotFoundException('Invitation not found');
    }

    if (invite.acceptedAt) {
      throw new BadRequestException('This invitation has already been accepted');
    }

    if (invite.expiresAt < new Date()) {
      throw new BadRequestException('This invitation has expired');
    }

    // Verify the user's email matches the invite
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user || user.email !== invite.email) {
      throw new BadRequestException('Invalid user for this invitation');
    }

    // Fetch role permissions if roleId is provided
    let rolePermissions: string[] = [];
    if (invite.roleId) {
      const role = await this.prisma.staffRole.findUnique({
        where: { id: invite.roleId },
        select: { permissions: true },
      });
      rolePermissions = role?.permissions ?? [];
    }

    // Create or update BusinessStaff
    const staff = await this.prisma.businessStaff.upsert({
      where: {
        userId_businessId: {
          userId,
          businessId: invite.businessId,
        },
      },
      create: {
        userId,
        businessId: invite.businessId,
        roleId: invite.roleId,
        permissions:
          invite.permissions.length > 0 ? invite.permissions : rolePermissions,
        invitedByUserId: invite.invitedByUserId,
        acceptedAt: new Date(),
      },
      update: {
        roleId: invite.roleId,
        permissions:
          invite.permissions.length > 0 ? invite.permissions : rolePermissions,
        revokedAt: null, // Re-activate if previously revoked
        acceptedAt: new Date(),
      },
      include: {
        role: true,
        business: {
          select: {
            id: true,
            businessName: true,
          },
        },
      },
    });

    // Mark invite as accepted
    await this.prisma.staffInvite.update({
      where: { id: invite.id },
      data: { acceptedAt: new Date() },
    });

    return staff;
  }

  /**
   * Revoke a staff member's access (soft-delete by setting revokedAt).
   */
  async revokeStaff(businessId: string, staffId: string): Promise<void> {
    const staff = await this.prisma.businessStaff.findUnique({
      where: { id: staffId },
    });

    if (!staff || staff.businessId !== businessId) {
      throw new NotFoundException('Staff member not found');
    }

    if (staff.revokedAt) {
      throw new BadRequestException('Staff access already revoked');
    }

    await this.prisma.businessStaff.update({
      where: { id: staffId },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * List pending invites for a business (excludes expired and accepted).
   */
  async listInvites(businessId: string) {
    const invites = await this.prisma.staffInvite.findMany({
      where: {
        businessId,
        acceptedAt: null,
        expiresAt: { gt: new Date() },
      },
      include: {
        invitedBy: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Manually fetch role info for each invite that has a roleId
    const invitesWithRoles = await Promise.all(
      invites.map(async (invite) => {
        if (invite.roleId) {
          const role = await this.prisma.staffRole.findUnique({
            where: { id: invite.roleId },
            select: { id: true, name: true },
          });
          return { ...invite, role };
        }
        return { ...invite, role: null };
      }),
    );

    return invitesWithRoles;
  }

  /**
   * Cancel a pending invite (soft-delete by setting acceptedAt to past date).
   */
  async cancelInvite(businessId: string, inviteId: string): Promise<void> {
    const invite = await this.prisma.staffInvite.findUnique({
      where: { id: inviteId },
    });

    if (!invite || invite.businessId !== businessId) {
      throw new NotFoundException('Invitation not found');
    }

    if (invite.acceptedAt) {
      throw new BadRequestException('Cannot cancel an accepted invitation');
    }

    // Delete the invite
    await this.prisma.staffInvite.delete({
      where: { id: inviteId },
    });
  }

  /**
   * Get invite details by token (for the accept flow).
   */
  async getInviteByToken(token: string) {
    const invite = await this.prisma.staffInvite.findUnique({
      where: { token },
      include: {
        business: {
          select: {
            businessName: true,
          },
        },
        invitedBy: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
    });

    if (!invite) {
      throw new NotFoundException('Invitation not found');
    }

    if (invite.acceptedAt) {
      throw new BadRequestException('This invitation has already been accepted');
    }

    if (invite.expiresAt < new Date()) {
      throw new BadRequestException('This invitation has expired');
    }

    // Manually fetch role if roleId is provided
    let role = null;
    if (invite.roleId) {
      role = await this.prisma.staffRole.findUnique({
        where: { id: invite.roleId },
        select: {
          name: true,
          description: true,
        },
      });
    }

    return { ...invite, role };
  }
}
