import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import type { PrismaService } from "../common/services/prisma.service";
import { executeVerifiedTenantErasure } from "./data-deletion-erasure";
import { WhatsappStatusService } from "../whatsapp/whatsapp-status.service";
import { DataDeletionService } from "./data-deletion.service";
import { createHmac } from "node:crypto";

// Local EMPTY dedicated test database only. Never loads .env or touches an existing tenant.
// Provision current schema + both additive migrations first. Everything synthetic rolls back.
async function main() {
  const url = new URL(process.env.PRIVACY_TEST_DATABASE_URL ?? "");
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Loopback DB required");
  assert(
    /^\/privacy_verification_[a-z0-9_]+$/.test(url.pathname),
    "Dedicated privacy_verification_* database required",
  );
  globalThis.fetch = async () => {
    throw new Error("Network providers forbidden during DB verification");
  };
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
  const rollback = new Error("ROLLBACK_SYNTHETIC_PRIVACY_FIXTURE");
  try {
    assert.equal(await db.business.count(), 0, "Database must be empty");
    assert.equal(await db.user.count(), 0, "Database must be empty");
    assert.equal(await db.metaDataRequest.count(), 0, "Database must be empty");
    try {
      await db.$transaction(
        async (tx) => {
          // Derive required scalar fixture fields from this repository schema, never production rows.
          const schema = readFileSync(resolve(__dirname, "../../prisma/schema.prisma"), "utf8");
          const enums = new Map(
            [...schema.matchAll(/enum (\w+) \{([\s\S]*?)^\}/gm)].map((match) => [
              match[1],
              match[2]
                .split("\n")
                .map((line) => line.trim())
                .find((line) => line && !line.startsWith("//"))!
                .split(/\s/)[0],
            ]),
          );
          let sequence = 0;
          const created: Array<{ model: string; id: string }> = [];
          async function create(model: string, overrides: Record<string, unknown> = {}) {
            const body = new RegExp(`model ${model} \\{([\\s\\S]*?)^\\}`, "m").exec(schema)?.[1];
            assert(body, `Missing model ${model}`);
            const data: Record<string, unknown> = {};
            for (const rawLine of body.split("\n")) {
              const line = rawLine.trim().split("//")[0];
              const field = /^(\w+)\s+(\w+)(\?|\[\])?(.*)$/.exec(line);
              if (
                !field ||
                field[3] === "?" ||
                field[4].includes("@default") ||
                field[4].includes("@updatedAt")
              )
                continue;
              const [, name, type, modifier] = field;
              if (modifier === "[]") {
                if (
                  ["String", "Int", "Float", "Boolean", "DateTime", "Json"].includes(type) ||
                  enums.has(type)
                )
                  data[name] = [];
                continue;
              }
              if (enums.has(type)) data[name] = enums.get(type);
              else if (type === "String") data[name] = `synthetic-${++sequence}-${randomUUID()}`;
              else if (type === "Int" || type === "Float" || type === "Decimal") data[name] = 1;
              else if (type === "Boolean") data[name] = false;
              else if (type === "DateTime") data[name] = new Date();
              else if (type === "Json") data[name] = {};
            }
            const delegate = model[0].toLowerCase() + model.slice(1);
            const row = await (tx as any)[delegate].create({ data: { ...data, ...overrides } });
            if (row.id) created.push({ model: delegate, id: row.id });
            return row;
          }
          const sharedUser = await create("User");
          const orphanUser = await create("User");
          const org = await create("Organization");
          const otherOrg = await create("Organization");
          const target = await create("Business", { organizationId: org.id });
          const other = await create("Business", { organizationId: otherOrg.id });
          await create("OrganizationMember", { userId: sharedUser.id, organizationId: org.id });
          await create("OrganizationMember", {
            userId: sharedUser.id,
            organizationId: otherOrg.id,
          });
          await create("OrganizationMember", { userId: orphanUser.id, organizationId: org.id });
          const role = await create("StaffRole", { businessId: target.id });
          await create("BusinessStaff", {
            businessId: target.id,
            userId: sharedUser.id,
            roleId: role.id,
          });
          await create("StaffInvite", { businessId: target.id, invitedByUserId: sharedUser.id });
          for (const model of [
            "OnboardingAttempt",
            "CoexistenceSync",
            "BusinessContact",
            "MigrationAttempt",
          ])
            await create(model, { businessId: target.id });
          const account = await create("WhatsappAccount", { businessId: target.id });
          const phone = await create("PhoneNumber", { whatsappAccountId: account.id });
          const unsharedPhone = await create("PhoneNumber", { whatsappAccountId: account.id });
          await tx.business.update({
            where: { id: other.id },
            data: { whatsappPhoneNumberId: phone.phoneNumberId },
          });
          await tx.whatsappRecipientState.create({
            data: { phoneNumberId: phone.phoneNumberId, recipientPhone: "+2348000000001" },
          });
          await tx.whatsappRecipientState.create({
            data: { phoneNumberId: unsharedPhone.phoneNumberId, recipientPhone: "+2348000000001" },
          });
          const integration = await create("MerchantIntegration", { businessId: target.id });
          await create("MerchantAction", { integrationId: integration.id });
          await create("MerchantActionLog", { integrationId: integration.id });
          const product = await create("Product", { businessId: target.id });
          const conversation = await create("Conversation", { businessId: target.id });
          await create("Message", { conversationId: conversation.id });
          const order = await create("Order", {
            businessId: target.id,
            conversationId: conversation.id,
          });
          await create("OrderItem", { orderId: order.id, productId: product.id });
          await create("OrderStatusHistory", { orderId: order.id });
          await create("Payment", { businessId: target.id, orderId: order.id });
          await create("Shipment", { businessId: target.id, orderId: order.id });
          await create("RefundRequest", {
            businessId: target.id,
            orderId: order.id,
            conversationId: conversation.id,
          });
          const service = await create("Service");
          await create("BusinessService", { businessId: target.id, serviceKey: service.key });
          for (const model of [
            "Notification",
            "PlatformControlSession",
            "ServiceUsageEvent",
            "LedgerEntry",
            "WithdrawalRequest",
            "ServiceFeedback",
            "DunningAttempt",
            "KycVerificationAttempt",
            "UsageLog",
          ])
            await create(model, { businessId: target.id });
          await create("MarketingLead", { convertedBusinessId: target.id });
          const beforeErasure = [...created];
          const redis = {
            set: async () => "OK",
            eval: async () => 1,
            keys: async () => [
              `agent:${target.id}:state`,
              `agent:${other.id}:state`,
              `agent:${target.id}suffix:state`,
            ],
            del: async (...keys: string[]) => {
              if (keys.some((key) => key.startsWith("agent:")))
                assert.deepEqual(keys, [`agent:${target.id}:state`]);
              return keys.length;
            },
          };
          const scopedDb = {
            ...tx,
            $transaction: async (
              action: ((client: typeof tx) => Promise<void>) | Promise<unknown>[],
            ) => (Array.isArray(action) ? Promise.all(action) : action(tx)),
          } as unknown as PrismaService;
          // Exercise the documented sequence: both tenants disconnect first.
          // Shared sender STOP state must survive even when all current routing links are gone.
          const disconnect = new WhatsappStatusService(
            scopedDb,
            redis as any,
            {} as any,
            {} as any,
            { getCredentialsForBusiness: async () => null } as any,
            { transitionOnDisconnect: async () => "REGISTERED" } as any,
          );
          await disconnect.disconnect(other.id);
          await disconnect.disconnect(target.id);
          assert.equal(
            await tx.phoneNumber.count({ where: { whatsappAccount: { businessId: target.id } } }),
            0,
          );
          assert.equal(
            (await tx.business.findUniqueOrThrow({ where: { id: target.id } }))
              .whatsappPhoneNumberId,
            null,
          );
          assert.equal(
            await tx.whatsappPhoneAssociation.count({ where: { businessId: target.id } }),
            2,
          );
          assert.equal(
            await tx.whatsappPhoneAssociation.count({ where: { businessId: other.id } }),
            1,
          );
          assert.equal(
            await tx.whatsappRecipientState.count(),
            2,
            "ordinary disconnect must not erase STOP state",
          );
          await executeVerifiedTenantErasure(scopedDb, redis as any, target.id, {
            supportCaseReference: "synthetic-case",
            operatorReference: "synthetic-operator",
            proofOfAccountControlReviewed: true,
            retentionAndLegalHoldsCleared: true,
            tenantWorkPausedAndDrained: true,
            historicalSenderScopeReconciled: true,
            verifiedUserIds: [sharedUser.id, orphanUser.id],
          });
          assert.equal(await tx.business.count({ where: { id: target.id } }), 0);
          assert.equal(await tx.business.count({ where: { id: other.id } }), 1);
          assert.equal(
            await tx.whatsappPhoneAssociation.count({ where: { businessId: target.id } }),
            0,
          );
          assert.equal(
            await tx.whatsappPhoneAssociation.count({ where: { businessId: other.id } }),
            1,
          );
          assert.equal(await tx.user.count({ where: { id: sharedUser.id } }), 1);
          assert.equal(await tx.user.count({ where: { id: orphanUser.id } }), 0);
          assert.equal(
            await tx.organizationMember.count({
              where: { userId: sharedUser.id, organizationId: otherOrg.id },
            }),
            1,
          );
          assert.equal(
            await tx.whatsappRecipientState.count({
              where: { phoneNumberId: phone.phoneNumberId },
            }),
            1,
          );
          assert.equal(
            await tx.whatsappRecipientState.count({
              where: { phoneNumberId: unsharedPhone.phoneNumberId },
            }),
            0,
          );
          // Every target-owned model and cascading merchant action/log was actually removed.
          const retained = new Set(
            [sharedUser.id, other.id, otherOrg.id, service.id].filter(Boolean),
          );
          for (const row of beforeErasure) {
            if (retained.has(row.id) || row.model === "organizationMember") continue;
            assert.equal(
              await (tx as any)[row.model].count({ where: { id: row.id } }),
              0,
              `Unremoved ${row.model}`,
            );
          }
          // Persisted receipt survives reconstructing the service; replay returns same code.
          const config = {
            get: (name: string) =>
              (
                ({
                  META_APP_SECRET: "synthetic-secret",
                  ENCRYPTION_KEY: "synthetic-key",
                  FRONTEND_URL: "https://example.test",
                }) as any
              )[name],
          };
          const payload = Buffer.from(
            JSON.stringify({ algorithm: "HMAC-SHA256", user_id: "123456", issued_at: 1 }),
          ).toString("base64url");
          const signed = `${createHmac("sha256", "synthetic-secret").update(payload).digest("base64url")}.${payload}`;
          const first = await new DataDeletionService(
            tx as unknown as PrismaService,
            config as any,
          ).requestDeletion(signed);
          const restarted = new DataDeletionService(tx as unknown as PrismaService, config as any);
          assert.deepEqual(await restarted.requestDeletion(signed), first);
          assert.equal(
            (await restarted.checkDeletionStatus(first.confirmation_code)).status,
            "MANUAL_REVIEW",
          );
          assert.equal(await tx.metaDataRequest.count(), 1);
          throw rollback;
        },
        { maxWait: 10000, timeout: 120000 },
      );
    } catch (error) {
      if (error !== rollback) throw error;
    }
    assert.equal(await db.business.count(), 0);
    assert.equal(await db.metaDataRequest.count(), 0);
    console.log(
      "Privacy DB verification passed: owned FK cleanup, refund ordering, shared identity isolation, durable receipts; all synthetic rows rolled back.",
    );
  } finally {
    await db.$disconnect();
  }
}
main().catch((error) => {
  console.error(
    "Privacy DB verification failed:",
    error instanceof Error ? error.message : "unknown error",
  );
  process.exitCode = 1;
});
