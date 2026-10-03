import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { CreateRoleDto } from './dto/create-role.dto';
import { InviteStaffDto } from './dto/invite-staff.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { StaffRoleService } from './staff-role.service';
import { StaffService } from './staff.service';

@Controller('staff')
@UseGuards(JwtAuthGuard)
export class StaffController {
  constructor(
    private readonly staff: StaffService,
    private readonly roles: StaffRoleService,
  ) {}

  // ========== Staff members ==========

  /**
   * List all staff members for the current business.
   */
  @Get()
  listStaff(@CurrentUser() user: AuthenticatedUser) {
    return this.staff.listStaff(user.businessId);
  }

  /**
   * Get details of a specific staff member.
   */
  @Get(':staffId')
  getStaffMember(
    @CurrentUser() user: AuthenticatedUser,
    @Param('staffId') staffId: string,
  ) {
    return this.staff.getStaffMember(user.businessId, staffId);
  }

  /**
   * Invite a new staff member by email.
   */
  @Post('invite')
  @HttpCode(HttpStatus.CREATED)
  async inviteStaff(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: InviteStaffDto,
  ) {
    // TODO: Once User table is wired to auth, use user.userId instead of a placeholder
    // For now, we'll need to look up the User by businessId since legacy auth only has businessId
    const business = await this.staff['prisma'].business.findUnique({
      where: { id: user.businessId },
      select: { ownerEmail: true },
    });

    // Find or create a User for the business owner (migration placeholder)
    let ownerUser = await this.staff['prisma'].user.findUnique({
      where: { email: business?.ownerEmail ?? user.email },
    });

    if (!ownerUser) {
      // Create a placeholder User for the legacy Business owner
      ownerUser = await this.staff['prisma'].user.create({
        data: {
          email: business?.ownerEmail ?? user.email,
          passwordHash: '', // Placeholder - real password is still in Business table
          firstName: null,
          lastName: null,
        },
      });
    }

    return this.staff.inviteStaff(user.businessId, ownerUser.id, dto);
  }

  /**
   * Accept an invitation (called after user signs up or logs in).
   * The token is in the URL; the user is identified from the JWT.
   */
  @Post('invite/:token/accept')
  @HttpCode(HttpStatus.OK)
  async acceptInvite(
    @CurrentUser() user: AuthenticatedUser,
    @Param('token') token: string,
  ) {
    // TODO: Once User table is wired to auth, use user.userId directly
    // For now, find or create a User based on the authenticated email
    let currentUser = await this.staff['prisma'].user.findUnique({
      where: { email: user.email },
    });

    if (!currentUser) {
      // Create a placeholder User
      currentUser = await this.staff['prisma'].user.create({
        data: {
          email: user.email,
          passwordHash: '', // Placeholder
          firstName: null,
          lastName: null,
        },
      });
    }

    return this.staff.acceptInvite(token, currentUser.id);
  }

  /**
   * Revoke a staff member's access.
   */
  @Delete(':staffId')
  @HttpCode(HttpStatus.NO_CONTENT)
  revokeStaff(
    @CurrentUser() user: AuthenticatedUser,
    @Param('staffId') staffId: string,
  ) {
    return this.staff.revokeStaff(user.businessId, staffId);
  }

  // ========== Invitations ==========

  /**
   * List pending invitations.
   */
  @Get('invites/list')
  listInvites(@CurrentUser() user: AuthenticatedUser) {
    return this.staff.listInvites(user.businessId);
  }

  /**
   * Get invite details by token (for the frontend to show before accepting).
   */
  @Get('invites/token/:token')
  getInviteByToken(@Param('token') token: string) {
    return this.staff.getInviteByToken(token);
  }

  /**
   * Cancel a pending invitation.
   */
  @Delete('invites/:inviteId')
  @HttpCode(HttpStatus.NO_CONTENT)
  cancelInvite(
    @CurrentUser() user: AuthenticatedUser,
    @Param('inviteId') inviteId: string,
  ) {
    return this.staff.cancelInvite(user.businessId, inviteId);
  }

  // ========== Roles ==========

  /**
   * List all roles for the business.
   */
  @Get('roles/list')
  listRoles(@CurrentUser() user: AuthenticatedUser) {
    return this.roles.listRoles(user.businessId);
  }

  /**
   * Get details of a specific role.
   */
  @Get('roles/:roleId')
  getRole(
    @CurrentUser() user: AuthenticatedUser,
    @Param('roleId') roleId: string,
  ) {
    return this.roles.getRole(user.businessId, roleId);
  }

  /**
   * Create a new custom role.
   */
  @Post('roles')
  @HttpCode(HttpStatus.CREATED)
  createRole(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateRoleDto,
  ) {
    return this.roles.createRole(user.businessId, dto);
  }

  /**
   * Update an existing role.
   */
  @Put('roles/:roleId')
  updateRole(
    @CurrentUser() user: AuthenticatedUser,
    @Param('roleId') roleId: string,
    @Body() dto: UpdateRoleDto,
  ) {
    return this.roles.updateRole(user.businessId, roleId, dto);
  }

  /**
   * Delete a role (only if no staff are assigned to it).
   */
  @Delete('roles/:roleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteRole(
    @CurrentUser() user: AuthenticatedUser,
    @Param('roleId') roleId: string,
  ) {
    return this.roles.deleteRole(user.businessId, roleId);
  }
}
