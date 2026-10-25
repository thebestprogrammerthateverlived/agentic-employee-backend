import type { PrismaService } from "../common/services/prisma.service";
import type { RedisService } from "../common/services/redis.service";

export interface VerifiedErasureApproval {
  supportCaseReference: string;
  operatorReference: string;
  proofOfAccountControlReviewed: true;
  retentionAndLegalHoldsCleared: true;
  tenantWorkPausedAndDrained: true;
  historicalSenderScopeReconciled: true;
  // Only identities independently verified as included in this erasure scope.
  verifiedUserIds?: string[];
}

/** Operator-only building block. No HTTP route and no ASID/asset inference.
 * The operator must separately reconcile backups, logs, providers and shared identities.
 * This function deliberately never marks a public receipt COMPLETED.
 */
export async function executeVerifiedTenantErasure(
  prisma: PrismaService,
  redis: RedisService,
  businessId: string,
  approval: VerifiedErasureApproval,
): Promise<void> {
  if (
    !approval?.supportCaseReference?.trim() ||
    !approval.operatorReference?.trim() ||
    approval.proofOfAccountControlReviewed !== true ||
    approval.retentionAndLegalHoldsCleared !== true ||
    approval.tenantWorkPausedAndDrained !== true ||
    approval.historicalSenderScopeReconciled !== true ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(businessId)
  ) {
    throw new Error("Documented identity, retention and work-drain review required");
  }
  await prisma.$transaction(
    async (tx) => {
      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { organizationId: true, whatsappPhoneNumberId: true },
      });
      if (!business)
        throw new Error("Business not found; reconcile prior fulfillment before retrying");
      const members = business.organizationId
        ? await tx.organizationMember.findMany({
            where: { organizationId: business.organizationId },
            select: { userId: true },
          })
        : [];
      const staff = await tx.businessStaff.findMany({
        where: { businessId },
        select: { userId: true },
      });
      const scopedUsers = new Set([...members, ...staff].map((row) => row.userId));
      const phones = await tx.phoneNumber.findMany({
        where: { whatsappAccount: { businessId } },
        select: { phoneNumberId: true },
      });
      const historicalPhones = await tx.whatsappPhoneAssociation.findMany({
        where: { businessId },
        select: { phoneNumberId: true },
      });
      const phoneIds = [
        ...new Set(
          [
            ...phones.map((p) => p.phoneNumberId),
            ...historicalPhones.map((p) => p.phoneNumberId),
            business.whatsappPhoneNumberId,
          ].filter((id): id is string => !!id),
        ),
      ];
      // Retain recipient state for any phone still referenced by another tenant.
      for (const phoneNumberId of phoneIds) {
        const sharedLegacy = await tx.business.count({
          where: { id: { not: businessId }, whatsappPhoneNumberId: phoneNumberId },
        });
        const sharedAccount = await tx.phoneNumber.count({
          where: { phoneNumberId, whatsappAccount: { businessId: { not: businessId } } },
        });
        const sharedHistorical = await tx.whatsappPhoneAssociation.count({
          where: { phoneNumberId, businessId: { not: businessId } },
        });
        if (!sharedLegacy && !sharedAccount && !sharedHistorical)
          await tx.whatsappRecipientState.deleteMany({ where: { phoneNumberId } });
      }
      // Child rows must precede their restrictive parents (including refunds/shipments before orders).
      await tx.refundRequest.deleteMany({ where: { businessId } });
      await tx.shipment.deleteMany({ where: { businessId } });
      await tx.payment.deleteMany({ where: { businessId } });
      await tx.orderItem.deleteMany({ where: { order: { businessId } } });
      await tx.orderStatusHistory.deleteMany({ where: { order: { businessId } } });
      await tx.order.deleteMany({ where: { businessId } });
      await tx.message.deleteMany({ where: { conversation: { businessId } } });
      await tx.conversation.deleteMany({ where: { businessId } });
      await tx.product.deleteMany({ where: { businessId } });
      await tx.merchantIntegration.deleteMany({ where: { businessId } }); // actions/logs cascade
      await tx.onboardingAttempt.deleteMany({ where: { businessId } });
      await tx.coexistenceSync.deleteMany({ where: { businessId } });
      await tx.businessContact.deleteMany({ where: { businessId } });
      await tx.migrationAttempt.deleteMany({ where: { businessId } });
      await tx.phoneNumber.deleteMany({ where: { whatsappAccount: { businessId } } });
      await tx.whatsappAccount.deleteMany({ where: { businessId } });
      await tx.notification.deleteMany({ where: { businessId } });
      await tx.platformControlSession.deleteMany({ where: { businessId } });
      await tx.businessService.deleteMany({ where: { businessId } });
      await tx.serviceUsageEvent.deleteMany({ where: { businessId } });
      await tx.ledgerEntry.deleteMany({ where: { businessId } });
      await tx.withdrawalRequest.deleteMany({ where: { businessId } });
      await tx.serviceFeedback.deleteMany({ where: { businessId } });
      await tx.dunningAttempt.deleteMany({ where: { businessId } });
      await tx.kycVerificationAttempt.deleteMany({ where: { businessId } });
      await tx.usageLog.deleteMany({ where: { businessId } }); // no FK: explicit cleanup
      await tx.marketingLead.deleteMany({ where: { convertedBusinessId: businessId } });
      await tx.businessStaff.deleteMany({ where: { businessId } });
      await tx.staffInvite.deleteMany({ where: { businessId } });
      // A malformed historical cross-tenant staff-role reference blocks erasure safely.
      await tx.staffRole.deleteMany({ where: { businessId } });
      await tx.whatsappPhoneAssociation.deleteMany({ where: { businessId } });
      await tx.business.delete({ where: { id: businessId } });
      if (
        business.organizationId &&
        !(await tx.business.count({ where: { organizationId: business.organizationId } }))
      ) {
        await tx.organizationMember.deleteMany({
          where: { organizationId: business.organizationId },
        });
        await tx.organization.delete({ where: { id: business.organizationId } });
      }
      // Only explicitly verified identities; shared accounts and foreign invitations survive.
      for (const userId of approval.verifiedUserIds ?? []) {
        if (!scopedUsers.has(userId)) continue;
        if (await tx.business.count({ where: { migratedToUserId: userId } })) continue;
        await tx.user.deleteMany({
          where: {
            id: userId,
            organizationMembers: { none: {} },
            businessStaff: { none: {} },
            staffInvitesSent: { none: {} },
          },
        });
      }
    },
    { timeout: 60000 },
  );
  const keys = await redis.keys(`*${businessId}*`);
  const escaped = businessId; // validated identifier contains no regex metacharacters
  const exactSegment = new RegExp(`(^|[:/])${escaped}($|[:/])`);
  const ownedKeys = keys.filter((key) => exactSegment.test(key));
  if (ownedKeys.length) await redis.del(...ownedKeys);
}
