import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import { PrismaService } from '../../../common/services/prisma.service';
import { PaymentAccountService } from '../../../payment/payment-account.service';
import type { InventorySource } from '../../../inventory/interfaces/inventory-source.interface';
import { WhatsappStatusService } from '../../../whatsapp/whatsapp-status.service';

/**
 * Live, owner-scoped introspection tools the support agent can call.
 *
 * SECURITY: every tool below is constructed with the businessId taken from the
 * owner's verified ownerPhone match in the control router. Tools NEVER accept
 * a businessId / tenant id from the LLM — there's nothing to pass in.
 */
export interface AccountToolDeps {
  prisma: PrismaService;
  payments: PaymentAccountService;
  inventory: InventorySource;
  whatsapp: WhatsappStatusService;
}

/** GET /payments/status equivalent — masked. */
export function createGetPaymentStatusTool(deps: AccountToolDeps, businessId: string) {
  return tool(
    async () => {
      const s = await deps.payments.getStatus(businessId);
      return JSON.stringify({
        storeIsLive: s.isLive,
        setupFeePaid: s.setupFeePaid,
        bankConnected: s.hasSubaccount,
        bankName: s.bankName,
        accountNumberMasked: s.accountNumberMasked, // already masked at service
        country: s.country,
        setupFee: s.setupFee,
      });
    },
    {
      name: 'get_my_payment_status',
      description:
        "Look up the owner's current payment/activation status: is the store live, has the setup fee been paid, is a payout bank connected, and the masked bank account.",
      schema: z.object({}),
    },
  );
}

/** Count of in-stock products via the resolved InventorySource. */
export function createGetInventoryCountTool(deps: AccountToolDeps, businessId: string) {
  return tool(
    async () => {
      // No dedicated count method on InventorySource; do a broad search and
      // also report categories. For the support context this is enough.
      const categories = await deps.inventory.getCategories(businessId);
      const sample = await deps.inventory.search(businessId, { searchTerms: '' });
      const health = await deps.inventory.healthCheck(businessId).catch(() => ({
        ok: false,
        reason: 'health check failed',
      }));
      return JSON.stringify({
        inventoryHealthy: health.ok,
        inventoryHealthReason: 'reason' in health ? health.reason ?? null : null,
        categoriesCount: categories.length,
        sampleCategories: categories.slice(0, 8),
        // sample.length is a floor (search caps at 8 in ManagedInventorySource);
        // it confirms whether the store has any products at all.
        sampleProductCount: sample.length,
      });
    },
    {
      name: 'get_my_inventory_count',
      description:
        "How many products and categories does the owner currently have, and is the inventory source healthy (Managed DB vs Google Sheets).",
      schema: z.object({}),
    },
  );
}

/** Most recent order with payment + items summary. */
export function createGetLastOrderTool(deps: AccountToolDeps, businessId: string) {
  return tool(
    async () => {
      const order = await deps.prisma.order.findFirst({
        where: { businessId },
        orderBy: { createdAt: 'desc' },
        include: {
          items: { select: { productName: true, quantity: true, unitPrice: true } },
          // Payment.currency does not exist on the schema — orders are NGN-only
          // in the MVP (Phase 2 widens via the Stripe provider). Stick to fields
          // the model actually has.
          payment: { select: { status: true, txRef: true, amount: true } },
        },
      });
      if (!order) {
        return JSON.stringify({ found: false, message: 'No orders yet.' });
      }
      // Mask the customer phone — owner already knows their own customers but
      // the LLM doesn't need full PII in its context window.
      const masked =
        order.customerPhone && order.customerPhone.length > 4
          ? `••••${order.customerPhone.slice(-4)}`
          : null;
      return JSON.stringify({
        found: true,
        id: order.id,
        createdAt: order.createdAt,
        paymentStatus: order.paymentStatus,
        customerPhoneMasked: masked,
        items: order.items.map((it) => ({
          name: it.productName,
          qty: it.quantity,
          unitPrice: it.unitPrice.toString(),
        })),
        payment: order.payment
          ? {
              status: order.payment.status,
              amount: order.payment.amount.toString(),
              currency: 'NGN',
              txRef: order.payment.txRef,
            }
          : null,
      });
    },
    {
      name: 'get_my_last_order',
      description:
        "The owner's most recent order — useful for 'where is my last payment?' / 'has order X paid?' questions. Customer phone is masked.",
      schema: z.object({}),
    },
  );
}

/** WhatsApp connection / health status. */
export function createGetWhatsappStatusTool(deps: AccountToolDeps, businessId: string) {
  return tool(
    async () => {
      const s = await deps.whatsapp.getStatus(businessId);
      return JSON.stringify({
        connected: s.connected,
        phoneNumber: s.phoneNumber,
        verifiedName: s.verifiedName,
        qualityRating: s.qualityRating,
        status: s.status,
        lastWebhookAt: s.lastWebhookAt,
      });
    },
    {
      name: 'get_my_whatsapp_status',
      description:
        "Is the owner's WhatsApp Business number connected to AgentEmployee, what is its quality rating, and when did Meta last deliver a webhook?",
      schema: z.object({}),
    },
  );
}

/** One-shot account snapshot — useful for 'what's my account state?' */
export function createGetAccountSummaryTool(deps: AccountToolDeps, businessId: string) {
  return tool(
    async () => {
      const biz = await deps.prisma.business.findUniqueOrThrow({
        where: { id: businessId },
        select: {
          ownerEmail: true,
          ownerName: true,
          businessName: true,
          inventoryMode: true,
          isLive: true,
          setupFeePaidAt: true,
          onboardingStatus: true,
          country: true,
        },
      });
      return JSON.stringify({
        ownerName: biz.ownerName,
        ownerEmail: biz.ownerEmail,
        businessName: biz.businessName,
        inventoryMode: biz.inventoryMode,
        storeIsLive: biz.isLive,
        setupFeePaid: !!biz.setupFeePaidAt,
        setupFeePaidAt: biz.setupFeePaidAt,
        onboardingStatus: biz.onboardingStatus,
        country: biz.country ?? 'NG',
      });
    },
    {
      name: 'get_my_account_summary',
      description:
        "One-shot snapshot of the owner's AgentEmployee account: identity, business name, inventory mode (managed/sheets), activation, onboarding status, country.",
      schema: z.object({}),
    },
  );
}
