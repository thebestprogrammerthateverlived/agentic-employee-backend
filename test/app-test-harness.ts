import { HttpStatus, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  FastifyAdapter,
  NestFastifyApplication,
} from "@nestjs/platform-fastify";
import fastifyCookie from "@fastify/cookie";
import rawBody from "fastify-raw-body";
import { createHmac } from "node:crypto";

import { AppModule } from "../src/app.module";
import { GlobalExceptionFilter } from "../src/common/filters/global-exception.filter";
import { PrismaService } from "../src/common/services/prisma.service";
import { RedisService } from "../src/common/services/redis.service";
import { EmailService } from "../src/common/services/email.service";
import { CloudinaryService } from "../src/common/services/cloudinary.service";
import { BULLMQ_CONNECTION } from "../src/queue/constants";
import { InboundMessageQueue } from "../src/queue/inbound-message.queue";
import { InboundMessageWorker } from "../src/queue/inbound-message.worker";
import { OrderPaidQueue } from "../src/queue/order-paid.queue";
import { OrderPaidWorker } from "../src/queue/order-paid.worker";
import { WhatsappSendRetryQueue } from "../src/queue/whatsapp-send-retry.queue";
import { WhatsappSendRetryWorker } from "../src/queue/whatsapp-send-retry.worker";
import { ConversationResumePingQueue } from "../src/queue/conversation-resume-ping.queue";
import { ConversationResumePingWorker } from "../src/queue/conversation-resume-ping.worker";
import { PAYMENT_PROVIDER } from "../src/payment/interfaces/payment-provider.interface";
import { FlutterwaveProvider } from "../src/payment/flutterwave.provider";
import { SHIPPING_PROVIDER } from "../src/shipping/shipping-provider.interface";
import { TerminalProvider } from "../src/shipping/providers/terminal.provider";
import { EasyshipProvider } from "../src/shipping/providers/easyship.provider";
import { ShipmentDeliveredQueue } from "../src/shipping/queues/shipment-delivered.queue";
import { ShipmentDeliveredWorker } from "../src/shipping/queues/shipment-delivered.worker";
import { RefundExecuteQueue } from "../src/refunds/queue/refund-execute.queue";
import { RefundExecuteWorker } from "../src/refunds/queue/refund-execute.worker";
import { ReceiptSendQueue } from "../src/receipts/queue/receipt-send.queue";
import { ReceiptSendWorker } from "../src/receipts/queue/receipt-send.worker";
import { CustomerNotifyQueue } from "../src/queue/customer-notify.queue";
import { CustomerNotifyWorker } from "../src/reengagement/customer-notify.worker";
import { OrderCheckoutQueue } from "../src/queue/order-checkout.queue";
import { OrderCheckoutWorker } from "../src/catalog/queue/order-checkout.worker";
import { CoexistenceSyncQueue } from "../src/whatsapp/coexistence/coexistence-sync.queue";
import { CoexistenceSyncWorker } from "../src/whatsapp/coexistence/coexistence-sync.worker";
import { BillingWithdrawalQueue } from "../src/billing/billing.queue";
import { BillingWithdrawalWorker } from "../src/billing/billing.worker";
import { BillingDunningQueue } from "../src/billing/billing-dunning.queue";
import { BillingDunningWorker } from "../src/billing/billing-dunning.worker";
import { BillingSchedulerService } from "../src/billing/services/billing-scheduler.service";
import { CatalogSchedulerService } from "../src/catalog/catalog-scheduler.service";
import { OrderFollowupSchedulerService } from "../src/orders/order-followup-scheduler.service";
import { RegistrationDeadlineSchedulerService } from "../src/whatsapp/registration-deadline-scheduler.service";
import { ReconciliationSchedulerService } from "../src/whatsapp/reconciliation-scheduler.service";
import { ConversationalComponentsService } from "../src/whatsapp/conversational-components.service";
import { ServiceCatalogService } from "../src/billing/services/service-catalog.service";

type Dict = Record<string, unknown>;

interface BusinessRecord extends Dict {
  id: string;
  organizationId: string;
  ownerEmail: string;
  ownerPhone: string;
  ownerName: string;
  businessName: string;
  passwordHash: string;
  tokenVersion: number;
  country: string;
  whatsappPhoneNumberId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TestAppContext {
  app: NestFastifyApplication;
  prisma: ReturnType<typeof createPrismaMock>;
  redis: ReturnType<typeof createRedisMock>;
  email: { sendMail: jest.Mock };
  inboundQueue: {
    enqueue: jest.Mock;
    enqueueTenantDebounced: jest.Mock;
    drainBuffer: jest.Mock;
  };
}

export async function createTestApp(): Promise<TestAppContext> {
  const prisma = createPrismaMock();
  const redis = createRedisMock();
  const email = { sendMail: jest.fn().mockResolvedValue(undefined) };
  const inboundQueue = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    enqueueTenantDebounced: jest.fn().mockResolvedValue(undefined),
    drainBuffer: jest.fn().mockResolvedValue(null),
  };
  const queue = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    onModuleDestroy: jest.fn().mockResolvedValue(undefined),
  };
  const lifecycle = {
    onModuleInit: jest.fn(),
    onApplicationBootstrap: jest.fn(),
    onModuleDestroy: jest.fn().mockResolvedValue(undefined),
  };
  const paymentProvider = {
    name: "mock",
    createSubaccount: jest.fn(),
    updateSubaccount: jest.fn(),
    resolveAccount: jest.fn(),
    getSubaccountNumericId: jest.fn(),
    listBanks: jest.fn().mockResolvedValue([]),
    createPaymentLink: jest.fn(),
    verifyTransaction: jest.fn(),
    verifyWebhookSignature: jest.fn().mockReturnValue(false),
    refundTransaction: jest.fn(),
  };
  const shippingProvider = {
    id: "mock",
    getQuotes: jest.fn().mockResolvedValue([]),
    createShipment: jest.fn(),
    getTracking: jest.fn().mockResolvedValue([]),
    verifyWebhookSignature: jest.fn().mockReturnValue(false),
    parseWebhook: jest.fn(),
  };

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(prisma)
    .overrideProvider(RedisService)
    .useValue(redis)
    .overrideProvider(EmailService)
    .useValue(email)
    .overrideProvider(CloudinaryService)
    .useValue({
      isConfigured: jest.fn().mockReturnValue(false),
      uploadImage: jest.fn(),
      uploadFromUrl: jest.fn(),
    })
    .overrideProvider(BULLMQ_CONNECTION)
    .useValue({ status: "ready", duplicate: jest.fn() })
    .overrideProvider(InboundMessageQueue)
    .useValue(inboundQueue)
    .overrideProvider(OrderPaidQueue)
    .useValue(queue)
    .overrideProvider(WhatsappSendRetryQueue)
    .useValue(queue)
    .overrideProvider(ConversationResumePingQueue)
    .useValue(queue)
    .overrideProvider(ShipmentDeliveredQueue)
    .useValue(queue)
    .overrideProvider(RefundExecuteQueue)
    .useValue(queue)
    .overrideProvider(ReceiptSendQueue)
    .useValue(queue)
    .overrideProvider(CustomerNotifyQueue)
    .useValue(queue)
    .overrideProvider(OrderCheckoutQueue)
    .useValue(queue)
    .overrideProvider(CoexistenceSyncQueue)
    .useValue(queue)
    .overrideProvider(BillingWithdrawalQueue)
    .useValue(queue)
    .overrideProvider(BillingDunningQueue)
    .useValue(queue)
    .overrideProvider(InboundMessageWorker)
    .useValue(lifecycle)
    .overrideProvider(OrderPaidWorker)
    .useValue(lifecycle)
    .overrideProvider(WhatsappSendRetryWorker)
    .useValue(lifecycle)
    .overrideProvider(ConversationResumePingWorker)
    .useValue(lifecycle)
    .overrideProvider(ShipmentDeliveredWorker)
    .useValue(lifecycle)
    .overrideProvider(RefundExecuteWorker)
    .useValue(lifecycle)
    .overrideProvider(ReceiptSendWorker)
    .useValue(lifecycle)
    .overrideProvider(CustomerNotifyWorker)
    .useValue(lifecycle)
    .overrideProvider(OrderCheckoutWorker)
    .useValue(lifecycle)
    .overrideProvider(CoexistenceSyncWorker)
    .useValue(lifecycle)
    .overrideProvider(BillingWithdrawalWorker)
    .useValue(lifecycle)
    .overrideProvider(BillingDunningWorker)
    .useValue(lifecycle)
    .overrideProvider(BillingSchedulerService)
    .useValue(lifecycle)
    .overrideProvider(CatalogSchedulerService)
    .useValue(lifecycle)
    .overrideProvider(OrderFollowupSchedulerService)
    .useValue(lifecycle)
    .overrideProvider(RegistrationDeadlineSchedulerService)
    .useValue(lifecycle)
    .overrideProvider(ReconciliationSchedulerService)
    .useValue(lifecycle)
    .overrideProvider(ConversationalComponentsService)
    .useValue(lifecycle)
    .overrideProvider(ServiceCatalogService)
    .useValue(lifecycle)
    .overrideProvider(PAYMENT_PROVIDER)
    .useValue(paymentProvider)
    .overrideProvider(FlutterwaveProvider)
    .useValue(paymentProvider)
    .overrideProvider(SHIPPING_PROVIDER)
    .useValue(shippingProvider)
    .overrideProvider(TerminalProvider)
    .useValue(shippingProvider)
    .overrideProvider(EasyshipProvider)
    .useValue(shippingProvider)
    .compile();

  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({ bodyLimit: 1024 * 1024 }),
  );

  await app.register(rawBody, {
    field: "rawBody",
    global: true,
    encoding: "utf8",
    runFirst: true,
  });
  await app.register(fastifyCookie);
  app.useBodyParser("application/json", undefined, (_req, body, done) => {
    const raw =
      typeof body === "string"
        ? body
        : Buffer.isBuffer(body)
          ? body.toString("utf8")
          : "";
    const str = raw.trim();
    if (!str) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(str));
    } catch (err) {
      const e = err as Error & { statusCode?: number };
      e.statusCode = HttpStatus.BAD_REQUEST;
      done(e, undefined);
    }
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalFilters(new GlobalExceptionFilter());

  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  return { app, prisma, redis, email, inboundQueue };
}

export function signMetaPayload(raw: string): string {
  return `sha256=${createHmac("sha256", process.env.META_APP_SECRET!)
    .update(raw)
    .digest("hex")}`;
}

export function parseJson<T>(payload: string): T {
  return JSON.parse(payload) as T;
}

export function registerDto(email = "owner@example.com") {
  return {
    email,
    password: "correct horse battery",
    ownerName: "Jane Owner",
    businessName: "Jane Stores",
    ownerPhone: "+2348012345678",
  };
}

function createPrismaMock() {
  const businesses = new Map<string, BusinessRecord>();
  const businessesByEmail = new Map<string, BusinessRecord>();
  const businessesByPhoneNumberId = new Map<string, BusinessRecord>();
  const conversations = new Map<string, Dict>();
  const recipientStates = new Map<string, Dict>();
  const messagesByWhatsappId = new Set<string>();
  let businessSeq = 0;
  let organizationSeq = 0;
  let conversationSeq = 0;
  let messageSeq = 0;

  const prisma = {
    $connect: jest.fn().mockResolvedValue(undefined),
    $disconnect: jest.fn().mockResolvedValue(undefined),
    $queryRaw: jest.fn().mockResolvedValue([{ ok: 1 }]),
    $transaction: jest.fn(async (input: unknown): Promise<unknown> => {
      if (Array.isArray(input)) return Promise.all(input);
      return (input as (tx: Dict) => Promise<unknown>)(prisma);
    }),
    organization: {
      create: jest.fn(async ({ data }: { data: Dict }) => ({
        id: `org_${++organizationSeq}`,
        ...data,
      })),
      delete: jest.fn().mockResolvedValue({}),
    },
    business: {
      create: jest.fn(async ({ data, select }: { data: Dict; select?: Dict }) => {
        const record = makeBusinessRecord(`biz_${++businessSeq}`, data);
        businesses.set(record.id, record);
        businessesByEmail.set(record.ownerEmail, record);
        if (record.whatsappPhoneNumberId) {
          businessesByPhoneNumberId.set(record.whatsappPhoneNumberId, record);
        }
        return selectFields(record, select);
      }),
      findUnique: jest.fn(async ({ where, select }: { where: Dict; select?: Dict }) => {
        const record = findBusiness(where, businesses, businessesByEmail, businessesByPhoneNumberId);
        return record ? selectFields(record, select) : null;
      }),
      findFirst: jest.fn(async ({ where, select }: { where?: Dict; select?: Dict } = {}) => {
        const record = [...businesses.values()].find((business) => {
          if (!where) return true;
          if (where.whatsappWabaId) return business.whatsappWabaId === where.whatsappWabaId;
          if (where.OR) return false;
          return Object.entries(where).every(([key, value]) => business[key] === value);
        });
        return record ? selectFields(record, select) : null;
      }),
      findUniqueOrThrow: jest.fn(async (args: { where: Dict; select?: Dict }): Promise<Dict> => {
        const record = await prisma.business.findUnique(args);
        if (!record) throw new Error("Business not found");
        return record;
      }),
      update: jest.fn(async ({ where, data, select }: { where: Dict; data: Dict; select?: Dict }) => {
        const record = findBusiness(where, businesses, businessesByEmail, businessesByPhoneNumberId);
        if (!record) throw new Error("Business not found");
        applyBusinessUpdate(record, data);
        businessesByEmail.set(record.ownerEmail, record);
        if (record.whatsappPhoneNumberId) {
          businessesByPhoneNumberId.set(record.whatsappPhoneNumberId, record);
        }
        return selectFields(record, select);
      }),
      delete: jest.fn().mockResolvedValue({}),
    },
    conversation: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(async ({ where, select }: { where: Dict; select?: Dict }) => {
        const record = [...conversations.values()].find((row) => matchesWhere(row, where));
        return record ? selectFields({ ...record }, select) : null;
      }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn(async ({ where, data }: { where: Dict; data: Dict }) => {
        let count = 0;
        for (const record of conversations.values()) {
          if (matchesWhere(record, where)) {
            Object.assign(record, data);
            count++;
          }
        }
        return { count };
      }),
      upsert: jest.fn(async ({ where, create, update, select }: {
        where: Dict; create: Dict; update?: Dict; select?: Dict;
      }) => {
        const identity = where.businessId_channel_customerRef_phoneNumberId as Dict;
        const key = JSON.stringify([
          identity.businessId, identity.channel, identity.customerRef, identity.phoneNumberId,
        ]);
        let record = conversations.get(key);
        if (!record) {
          record = { id: `conv_${++conversationSeq}`, lastCustomerMessageAt: null, ...create };
          conversations.set(key, record);
        } else {
          Object.assign(record, update);
        }
        return selectFields({ ...record }, select);
      }),
    },
    whatsappRecipientState: {
      findUnique: jest.fn(async ({ where, select }: { where: Dict; select?: Dict }) => {
        const identity = where.phoneNumberId_recipientPhone as Dict;
        const record = recipientStates.get(JSON.stringify([identity.phoneNumberId, identity.recipientPhone]));
        return record ? selectFields({ ...record }, select) : null;
      }),
      upsert: jest.fn(async ({ where, create, update }: { where: Dict; create: Dict; update: Dict }) => {
        const identity = where.phoneNumberId_recipientPhone as Dict;
        const key = JSON.stringify([identity.phoneNumberId, identity.recipientPhone]);
        let record = recipientStates.get(key);
        if (!record) {
          record = {
            lastInboundAt: null,
            optedInAt: null,
            optedOutAt: null,
            subscriptionChangedAt: null,
            ...create,
          };
          recipientStates.set(key, record);
        } else {
          Object.assign(record, update);
        }
        return { ...record };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Dict; data: Dict }) => {
        let count = 0;
        for (const record of recipientStates.values()) {
          if (matchesWhere(record, where)) {
            Object.assign(record, data);
            count++;
          }
        }
        return { count };
      }),
    },
    message: {
      create: jest.fn(async ({ data }: { data: Dict }) => {
        const whatsappMessageId = data.whatsappMessageId as string | undefined;
        if (whatsappMessageId && messagesByWhatsappId.has(whatsappMessageId)) {
          const err = new Error("Unique constraint failed") as Error & {
            code?: string;
          };
          err.code = "P2002";
          throw err;
        }
        if (whatsappMessageId) messagesByWhatsappId.add(whatsappMessageId);
        return { id: `msg_${++messageSeq}`, ...data };
      }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    order: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: 0 } }),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    product: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(async ({ data }: { data: Dict }) => ({ id: "product_1", ...data })),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(async ({ where, data }: { where: Dict; data: Dict }) => ({
        id: where.id,
        ...data,
      })),
    },
    usageLog: {
      aggregate: jest.fn().mockResolvedValue({
        _sum: { totalTokens: 321, estimatedCostMicros: 123_000 },
        _count: 2,
      }),
      create: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([
        {
          model: "test-model",
          caller: "agent",
          inputTokens: 100,
          outputTokens: 50,
          estimatedCostMicros: 350,
        },
      ]),
    },
    notification: {
      create: jest.fn(async ({ data }: { data: Dict }) => ({
        id: "notification_1",
        channel: data.channel,
        status: data.status,
      })),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    shipment: genericModel(),
    refundRequest: genericModel(),
    payment: genericModel(),
    orderItem: genericModel(),
    orderStatusHistory: genericModel(),
    platformControlSession: genericModel(),
  };

  return Object.assign(prisma, {
    seedBusiness(data: Partial<BusinessRecord> = {}) {
      const record = makeBusinessRecord(data.id ?? `biz_${++businessSeq}`, data);
      businesses.set(record.id, record);
      businessesByEmail.set(record.ownerEmail, record);
      if (record.whatsappPhoneNumberId) {
        businessesByPhoneNumberId.set(record.whatsappPhoneNumberId, record);
      }
      return record;
    },
    businesses,
  });
}

function createRedisMock() {
  const kv = new Map<string, string>();
  const lists = new Map<string, string[]>();

  const redis = {
    kv,
    lists,
    connect: jest.fn().mockResolvedValue(undefined),
    quit: jest.fn().mockResolvedValue(undefined),
    ping: jest.fn().mockResolvedValue("PONG"),
    get: jest.fn(async (key: string) => kv.get(key) ?? null),
    set: jest.fn(async (key: string, value: string, ...args: string[]) => {
      if (args.includes("NX") && kv.has(key)) return null;
      kv.set(key, value);
      return "OK";
    }),
    setex: jest.fn(async (key: string, _ttl: number, value: string) => {
      kv.set(key, value);
      return "OK";
    }),
    incr: jest.fn(async (key: string) => {
      const next = Number(kv.get(key) ?? "0") + 1;
      kv.set(key, String(next));
      return next;
    }),
    expire: jest.fn().mockResolvedValue(1),
    rpush: jest.fn(async (key: string, value: string) => {
      const list = lists.get(key) ?? [];
      list.push(value);
      lists.set(key, list);
      return list.length;
    }),
    lrange: jest.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) ?? [];
      const normalizedStop = stop < 0 ? list.length : stop + 1;
      return list.slice(start, normalizedStop);
    }),
    lpush: jest.fn(async (key: string, value: string) => {
      const list = lists.get(key) ?? [];
      list.unshift(value);
      lists.set(key, list);
      return list.length;
    }),
    ltrim: jest.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) ?? [];
      lists.set(key, list.slice(start, stop + 1));
      return "OK";
    }),
    del: jest.fn(async (...keys: string[]) => {
      let removed = 0;
      for (const key of keys) {
        if (kv.delete(key)) removed += 1;
        if (lists.delete(key)) removed += 1;
      }
      return removed;
    }),
    keys: jest.fn(async (pattern: string) => {
      const fragment = pattern.replace(/\*/g, "");
      return [...kv.keys(), ...lists.keys()].filter((key) => key.includes(fragment));
    }),
    eval: jest.fn().mockResolvedValue(1),
    multi: jest.fn(() => {
      const ops: Array<() => void> = [];
      const chain = {
        set(key: string, value: string) {
          ops.push(() => kv.set(key, value));
          return chain;
        },
        lpush(key: string, value: string) {
          ops.push(() => {
            const list = lists.get(key) ?? [];
            list.unshift(value);
            lists.set(key, list);
          });
          return chain;
        },
        ltrim(key: string, start: number, stop: number) {
          ops.push(() => {
            const list = lists.get(key) ?? [];
            lists.set(key, list.slice(start, stop + 1));
          });
          return chain;
        },
        expire() {
          return chain;
        },
        exec: jest.fn(async () => {
          ops.forEach((op) => op());
          return [];
        }),
      };
      return chain;
    }),
  };

  return redis;
}

function makeBusinessRecord(id: string, data: Dict): BusinessRecord {
  const now = new Date("2026-07-13T12:00:00.000Z");
  const ownerEmail = String(data.ownerEmail ?? data.email ?? "owner@example.com").toLowerCase();
  return {
    id,
    organizationId: String(data.organizationId ?? "org_1"),
    ownerPhone: String(data.ownerPhone ?? "+2348012345678"),
    ownerName: String(data.ownerName ?? "Jane Owner"),
    businessName: String(data.businessName ?? "Jane Stores"),
    passwordHash: String(data.passwordHash ?? "hash"),
    tokenVersion: Number(data.tokenVersion ?? 0),
    country: String(data.country ?? "NG"),
    whatsappPhoneNumberId: (data.whatsappPhoneNumberId as string | null) ?? null,
    ownerWhatsappVerified: false,
    aiTone: "friendly",
    aiGreeting: "Hello!",
    defaultLanguage: "auto",
    faq: {},
    customInstructions: "",
    inventoryMode: "MANAGED",
    onboardingStatus: "REGISTERED",
    onboardingPath: "NEW",
    isLive: false,
    notificationPrefs: {},
    vatRegistered: false,
    vatNumber: null,
    businessAddress: null,
    receiptFooterNote: null,
    outsideWindowTemplatesEnabled: false,
    eventTemplates: {},
    shippingEnabled: false,
    createdAt: now,
    updatedAt: now,
    ...data,
    ownerEmail,
  };
}

function findBusiness(
  where: Dict,
  businesses: Map<string, BusinessRecord>,
  businessesByEmail: Map<string, BusinessRecord>,
  businessesByPhoneNumberId: Map<string, BusinessRecord>,
): BusinessRecord | undefined {
  if (where.id) return businesses.get(String(where.id));
  if (where.ownerEmail) return businessesByEmail.get(String(where.ownerEmail).toLowerCase());
  if (where.whatsappPhoneNumberId) {
    return businessesByPhoneNumberId.get(String(where.whatsappPhoneNumberId));
  }
  return undefined;
}

function applyBusinessUpdate(record: BusinessRecord, data: Dict): void {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && "increment" in value) {
      record[key] = Number(record[key] ?? 0) + Number((value as { increment: number }).increment);
    } else if (value !== undefined) {
      record[key] = value;
    }
  }
  record.updatedAt = new Date("2026-07-13T12:30:00.000Z");
}

function selectFields<T extends Dict>(record: T, select?: Dict): T {
  if (!select) return record;
  const out: Dict = {};
  for (const [key, include] of Object.entries(select)) {
    if (include) out[key] = record[key];
  }
  return out as T;
}

/** Only the scalar/date predicates used by the recipient policy and webhook updates. */
function matchesWhere(record: Dict, where: Dict): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === "OR") {
      return Array.isArray(expected) && expected.some((branch: Dict) => matchesWhere(record, branch));
    }
    const actual = record[key];
    if (expected instanceof Date) {
      return actual instanceof Date && actual.getTime() === expected.getTime();
    }
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      return Object.entries(expected).every(([operator, value]) => {
        const lhs = actual instanceof Date ? actual.getTime() : actual;
        const rhs = value instanceof Date ? value.getTime() : value;
        if (operator === "lt") return typeof lhs === "number" && typeof rhs === "number" && lhs < rhs;
        if (operator === "lte") return typeof lhs === "number" && typeof rhs === "number" && lhs <= rhs;
        if (operator === "equals") return lhs === rhs;
        throw new Error(`Unsupported test predicate: ${operator}`);
      });
    }
    return actual === expected;
  });
}

function genericModel() {
  return {
    aggregate: jest.fn().mockResolvedValue({ _sum: {} }),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn(async ({ data }: { data: Dict }) => ({ id: "mock_id", ...data })),
    delete: jest.fn().mockResolvedValue({}),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    findUnique: jest.fn().mockResolvedValue(null),
    findUniqueOrThrow: jest.fn().mockResolvedValue({}),
    update: jest.fn(async ({ data }: { data: Dict }) => ({ id: "mock_id", ...data })),
    upsert: jest.fn(async ({ create }: { create: Dict }) => ({ id: "mock_id", ...create })),
  };
}
