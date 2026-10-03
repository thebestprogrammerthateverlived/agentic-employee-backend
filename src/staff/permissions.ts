/**
 * Permission constants for staff role-based access control.
 *
 * Each business defines its own StaffRoles with permission arrays drawn from
 * these keys. The wildcard '*' grants full access (owner role).
 */
export const PERMISSIONS = {
  // Inventory
  'inventory:read': 'View products and stock',
  'inventory:write': 'Add, edit, delete products',
  'inventory:import': 'Bulk import/export',

  // Orders
  'orders:read': 'View orders',
  'orders:update': 'Update order status',
  'orders:cancel': 'Cancel orders',

  // Conversations
  'conversations:read': 'View conversations',
  'conversations:reply': 'Reply to customers',
  'conversations:takeover': 'Take over from AI',

  // Billing
  'billing:read': 'View billing and balance',
  'billing:withdraw': 'Request withdrawals',
  'billing:manage': 'Enable/disable services',

  // Settings
  'settings:read': 'View settings',
  'settings:write': 'Change settings',

  // Staff
  'staff:read': 'View staff members',
  'staff:manage': 'Invite/revoke staff',
  'staff:roles': 'Create/edit roles',

  // Wildcard
  '*': 'Full access (owner)',
} as const;

export type Permission = keyof typeof PERMISSIONS;

/**
 * Returns true if the given permissions array includes the wildcard or the
 * specific permission. Use this for authorization checks.
 */
export function hasPermission(
  userPermissions: string[],
  required: Permission,
): boolean {
  return userPermissions.includes('*') || userPermissions.includes(required);
}
