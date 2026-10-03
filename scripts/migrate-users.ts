#!/usr/bin/env tsx
/**
 * Data migration script for Phase 9: Organizations + staff roles
 *
 * Migrates existing Business-based accounts to the new User model. For each
 * Business with ownerEmail + passwordHash:
 *   1. Creates an Organization (or reuses if email already seen)
 *   2. Creates a User (or reuses if email already seen)
 *   3. Creates an OrganizationMember (OWNER role)
 *   4. Updates Business.organizationId and Business.migratedToUserId
 *
 * Handles duplicate emails gracefully: if multiple Businesses share the same
 * ownerEmail, they get ONE User and multiple OrganizationMembers.
 *
 * Run with: pnpm run migrate:users
 *
 * IMPORTANT: This is a ONE-TIME operation. Run it AFTER the schema migration
 * (20260930120000_add_organizations_users) and BEFORE wiring the new auth flow.
 */

import 'dotenv/config';
import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required. Set it in .env or as an env var.');
  process.exit(1);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: databaseUrl }),
});

interface MigrationStats {
  businessesProcessed: number;
  organizationsCreated: number;
  usersCreated: number;
  membershipsCreated: number;
  errors: Array<{ businessId: string; error: string }>;
}

async function main() {
  console.log('🚀 Starting Phase 9 user migration...\n');

  const stats: MigrationStats = {
    businessesProcessed: 0,
    organizationsCreated: 0,
    usersCreated: 0,
    membershipsCreated: 0,
    errors: [],
  };

  // Track emails we've already processed to avoid duplicate User creation
  const processedEmails = new Map<string, string>(); // email → userId

  // Fetch all businesses that need migration (have ownerEmail + passwordHash, not yet migrated)
  const businesses = await prisma.business.findMany({
    where: {
      migratedToUserId: { equals: null },
    },
    orderBy: { createdAt: 'asc' },
  });

  console.log(`📊 Found ${businesses.length} businesses to migrate\n`);

  if (businesses.length === 0) {
    console.log('✅ No businesses need migration. All done!');
    return;
  }

  for (const business of businesses) {
    try {
      console.log(`\n--- Processing business: ${business.businessName} (${business.id})`);
      console.log(`    Email: ${business.ownerEmail}`);

      const email = business.ownerEmail;
      const passwordHash = business.passwordHash;
      const phone = business.ownerPhone || null;
      const name = business.ownerName || 'Owner';

      // Parse name into firstName / lastName (simple split on space)
      const nameParts = name.trim().split(/\s+/);
      const firstName = nameParts[0] || null;
      const lastName = nameParts.slice(1).join(' ') || null;

      let userId: string;

      // Check if we've already created a User for this email
      if (processedEmails.has(email)) {
        userId = processedEmails.get(email)!;
        console.log(`    ℹ️  User already exists for ${email} (userId: ${userId})`);
      } else {
        // Check if a User with this email already exists in the DB (in case script was run partially)
        const existingUser = await prisma.user.findUnique({
          where: { email },
        });

        if (existingUser) {
          userId = existingUser.id;
          processedEmails.set(email, userId);
          console.log(`    ℹ️  Found existing User in DB for ${email} (userId: ${userId})`);
        } else {
          // Create new User
          const user = await prisma.user.create({
            data: {
              email,
              passwordHash,
              phone,
              firstName,
              lastName,
              tokenVersion: business.tokenVersion || 0,
            },
          });
          userId = user.id;
          processedEmails.set(email, userId);
          stats.usersCreated++;
          console.log(`    ✅ Created User (userId: ${userId})`);
        }
      }

      // Create Organization (one per business for now — Phase 2 will consolidate)
      const org = await prisma.organization.create({
        data: {
          name: business.businessName,
        },
      });
      stats.organizationsCreated++;
      console.log(`    ✅ Created Organization (orgId: ${org.id})`);

      // Create OrganizationMember (OWNER role)
      const member = await prisma.organizationMember.create({
        data: {
          userId,
          organizationId: org.id,
          role: 'OWNER',
        },
      });
      stats.membershipsCreated++;
      console.log(`    ✅ Created OrganizationMember (memberId: ${member.id})`);

      // Update Business to link to org and user
      await prisma.business.update({
        where: { id: business.id },
        data: {
          organizationId: org.id,
          migratedToUserId: userId,
        },
      });
      stats.businessesProcessed++;
      console.log(`    ✅ Updated Business (linked to org + user)`);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error(`    ❌ ERROR: ${errorMsg}`);
      stats.errors.push({
        businessId: business.id,
        error: errorMsg,
      });
    }
  }

  // Summary
  console.log('\n\n=== Migration Summary ===');
  console.log(`Businesses processed: ${stats.businessesProcessed}/${businesses.length}`);
  console.log(`Organizations created: ${stats.organizationsCreated}`);
  console.log(`Users created: ${stats.usersCreated}`);
  console.log(`Memberships created: ${stats.membershipsCreated}`);

  if (stats.errors.length > 0) {
    console.log(`\n⚠️  Errors encountered: ${stats.errors.length}`);
    stats.errors.forEach((e) => {
      console.log(`  - Business ${e.businessId}: ${e.error}`);
    });
  } else {
    console.log('\n✅ All businesses migrated successfully!');
  }
}

main()
  .catch((err) => {
    console.error('\n💥 Fatal error:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
