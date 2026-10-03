# Staff Management Module

Multi-user access control for businesses. Each business can invite staff members, assign roles with granular permissions, and manage access.

## Architecture

- **BusinessStaff**: User access to a specific business (many-to-many: User ↔ Business)
- **StaffRole**: Custom role templates per business with permission arrays
- **StaffInvite**: Pending email-based invitations (7-day expiry, secure random tokens)

## Default Roles

Seeded automatically for each new business:

1. **Owner**: Full access (`permissions: ['*']`)
2. **Staff**: Basic access (inventory read, orders read/update, conversations read/reply)

## Permissions

Defined in `src/staff/permissions.ts`:

- **Inventory**: `inventory:read`, `inventory:write`, `inventory:import`
- **Orders**: `orders:read`, `orders:update`, `orders:cancel`
- **Conversations**: `conversations:read`, `conversations:reply`, `conversations:takeover`
- **Billing**: `billing:read`, `billing:withdraw`, `billing:manage`
- **Settings**: `settings:read`, `settings:write`
- **Staff**: `staff:read`, `staff:manage`, `staff:roles`
- **Wildcard**: `*` (full access)

## REST API Endpoints

All endpoints require `Authorization: Bearer <jwt>` header.

### Staff Members

- `GET /staff` — List all staff members for the current business
- `GET /staff/:staffId` — Get details of a specific staff member
- `POST /staff/invite` — Invite a new staff member
  ```json
  {
    "email": "user@example.com",
    "roleId": "role_xyz123",  // optional
    "permissions": ["inventory:read", "orders:read"]  // optional, overrides role
  }
  ```
- `POST /staff/invite/:token/accept` — Accept an invitation (user must be authenticated)
- `DELETE /staff/:staffId` — Revoke staff access (soft-delete)

### Invitations

- `GET /staff/invites/list` — List pending invitations
- `GET /staff/invites/token/:token` — Get invite details (for preview before accepting)
- `DELETE /staff/invites/:inviteId` — Cancel a pending invitation

### Roles

- `GET /staff/roles/list` — List all roles
- `GET /staff/roles/:roleId` — Get role details
- `POST /staff/roles` — Create a custom role
  ```json
  {
    "name": "Manager",
    "description": "Can manage inventory and orders",
    "permissions": ["inventory:read", "inventory:write", "orders:read", "orders:update"]
  }
  ```
- `PUT /staff/roles/:roleId` — Update a role
- `DELETE /staff/roles/:roleId` — Delete a role (only if no staff assigned)

## Invitation Flow

1. **Owner invites**: `POST /staff/invite` with email + roleId/permissions
2. **Email sent**: Secure link `${FRONTEND_URL}/invite/${token}` (7-day expiry)
3. **User accepts**: After login/signup, `POST /staff/invite/:token/accept`
4. **BusinessStaff created**: User gains access to the business with assigned permissions

## Permission Checking

Use the helper function from `permissions.ts`:

```typescript
import { hasPermission } from './staff/permissions';

const userPermissions = ['inventory:read', 'orders:read'];
if (hasPermission(userPermissions, 'inventory:write')) {
  // User can write inventory
}
```

Wildcard `*` always grants all permissions.

## Phase 9 Migration Notes

⚠️ **Current limitation**: The auth system still uses `Business` as the account entity (legacy). The controller includes **temporary migration code** that creates placeholder `User` records for:
- Business owners (when inviting)
- Staff members (when accepting)

Once Phase 9 auth refactor completes (User-based auth), remove these workarounds from:
- `StaffController.inviteStaff()` (lines with `prisma.user.findUnique` / `create`)
- `StaffController.acceptInvite()` (same pattern)

The services are already future-proof and accept `userId` directly.

## Seeding Default Roles

Called automatically during business registration:

```typescript
await this.staffRoleService.seedDefaultRoles(businessId);
```

Idempotent — only creates roles if none exist.

## Error Handling

- **ConflictException**: User already a staff member, or duplicate role name
- **NotFoundException**: Staff/role/invite not found, or business mismatch
- **BadRequestException**: Expired/accepted invite, invalid role, or role with active staff (on delete)

## Email Templates

Invitation email includes:
- Inviter name (or email if name not set)
- Business name
- Clickable accept link
- 7-day expiry notice

Customize in `StaffService.inviteStaff()`.

## Testing

Once test specs are added:

```bash
pnpm exec jest src/staff/*.spec.ts
```

## Integration Checklist

- [x] StaffModule registered in AppModule
- [x] Prisma schema includes User, BusinessStaff, StaffRole, StaffInvite
- [x] EmailService configured (RESEND_API_KEY + EMAIL_FROM)
- [x] FRONTEND_URL set for invitation links
- [ ] Frontend `/invite/:token` accept flow
- [ ] Frontend staff management UI (list/invite/revoke)
- [ ] Frontend role management UI (create/edit/delete)
- [ ] Call `seedDefaultRoles()` during business registration
- [ ] Phase 9: Replace temp User creation with real userId from JWT
