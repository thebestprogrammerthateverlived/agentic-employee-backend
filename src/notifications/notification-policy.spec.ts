import { ServiceUnavailableException } from "@nestjs/common";

import { EmailChannel } from "./channels/email.channel";
import { WhatsappChannel } from "./channels/whatsapp.channel";
import { NotificationsService } from "./notifications.service";
import { NotificationChannel, NotificationType } from "./dto/notification-type.enum";
import {
  WhatsappPolicyBlockedException,
  WhatsappPolicyBlockedReason,
} from "../whatsapp/whatsapp-recipient-policy.types";
import { WhatsappRateLimitedException } from "../whatsapp/whatsapp-rate-limit.exceptions";

describe("Merchant notification delivery policy", () => {
  let service: NotificationsService;
  let businesses: Map<string, any>;
  let rows: any[];
  let emails: any[];
  let whatsappAttempts: Array<{ phoneNumberId: string; to: string; payload: any; opts: any }>;
  let blockedReason: WhatsappPolicyBlockedReason | undefined;
  let configured: boolean;
  let mailFails: boolean;
  let blockedWhatsappWriteFails: boolean;
  let senderUnavailable: boolean;
  let rateLimited: boolean;
  let queuedResult: boolean;
  let fetchMock: jest.SpyInstance;

  const payload = {
    amount: 12000, orderId: "test-order-123456", customerName: "Test Customer",
    customerPhone: "2348000000003", reason: "Customer requested a person",
    conversationUrl: "https://app.example.test/conversations/test-conversation",
  };
  const send = (channel: NotificationChannel | null = null, type = NotificationType.HUMAN_TAKEOVER_REQUESTED) =>
    service.send("merchant-a", type, channel, payload);
  const setPrefs = (channels: NotificationChannel[]) => {
    businesses.get("merchant-a").notificationPrefs = { [NotificationType.HUMAN_TAKEOVER_REQUESTED]: channels };
  };

  beforeEach(() => {
    businesses = new Map([
      ["merchant-a", {
        ownerName: "Owner A", ownerEmail: "merchant-a@example.test", ownerPhone: "2348000000001",
        businessName: "Store A", notificationPrefs: {},
      }],
      ["merchant-b", {
        ownerName: "Owner B", ownerEmail: "merchant-b@example.test", ownerPhone: "2348000000002",
        businessName: "Store B", notificationPrefs: { HUMAN_TAKEOVER_REQUESTED: [NotificationChannel.WHATSAPP] },
      }],
    ]);
    rows = [];
    emails = [];
    whatsappAttempts = [];
    blockedReason = undefined;
    configured = true;
    mailFails = false;
    blockedWhatsappWriteFails = false;
    senderUnavailable = false;
    rateLimited = false;
    queuedResult = false;
    const prisma: any = {
      business: { findUnique: async ({ where }: any) => businesses.get(where.id) ?? null },
      notification: { create: async ({ data }: any) => {
        if (blockedWhatsappWriteFails && data.channel === "WHATSAPP" && data.error?.startsWith("whatsapp-policy:")) {
          throw new Error("Synthetic WhatsApp notification write failure");
        }
        const row = { id: `notification-${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      } },
    };
    const email = new EmailChannel({ sendMail: async (message: any) => {
      if (mailFails) throw new Error("Synthetic email failure");
      emails.push(message);
    } } as any);
    const whatsapp = new WhatsappChannel({
      getControlContext: () => {
        if (!configured) throw new ServiceUnavailableException("Synthetic missing control configuration");
        return { phoneNumberId: "platform-control", token: "synthetic" };
      },
      sendMessageRateLimited: async (phoneNumberId: string, to: string, message: any, opts: any) => {
        whatsappAttempts.push({ phoneNumberId, to, payload: message, opts });
        if (senderUnavailable) throw new ServiceUnavailableException("Synthetic recipient policy store unavailable");
        if (rateLimited) throw new WhatsappRateLimitedException();
        if (blockedReason) throw new WhatsappPolicyBlockedException(blockedReason);
        if (queuedResult) return { queued: true };
        return { messageId: "outbound-test" };
      },
    } as any);
    service = new NotificationsService(prisma, email, whatsapp);
    fetchMock = jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected network request in offline notification test");
    });
  });

  afterEach(() => {
    expect(fetchMock).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it.each([
    NotificationType.HUMAN_TAKEOVER_REQUESTED,
    NotificationType.ORDER_PAID,
    NotificationType.RESUME_AGENT_PROMPT,
    NotificationType.REFUND_EXECUTED,
  ])("delivers an event with no saved preference by email only: %s", async (type) => {
    await send(null, type);
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe("merchant-a@example.test");
    expect(whatsappAttempts).toEqual([]);
    expect(rows).toMatchObject([{ businessId: "merchant-a", channel: "EMAIL", status: "SENT" }]);
  });

  it("marks enabled WhatsApp owner alerts proactive at the sender boundary", async () => {
    setPrefs([NotificationChannel.WHATSAPP]);
    await send();
    expect(whatsappAttempts).toHaveLength(1);
    expect(whatsappAttempts[0]).toMatchObject({
      phoneNumberId: "platform-control", to: "2348000000001",
      opts: { purpose: "proactive", useControl: true, skipRetryEnqueue: true },
    });
    expect(emails).toEqual([]);
    expect(rows).toMatchObject([{ channel: "WHATSAPP", status: "SENT" }]);
  });

  it.each(["window_closed", "opted_out", "opt_in_required"] as const)(
    "persists blocked WhatsApp and emails the merchant once: %s", async (reason) => {
      setPrefs([NotificationChannel.WHATSAPP]);
      blockedReason = reason;
      const result = await send();
      expect(result).toHaveLength(2);
      expect(rows).toMatchObject([
        { businessId: "merchant-a", channel: "WHATSAPP", status: "FAILED", error: `whatsapp-policy:${reason}` },
        { businessId: "merchant-a", channel: "EMAIL", status: "SENT" },
      ]);
      expect(emails).toHaveLength(1);
      expect(emails[0]).toMatchObject({ to: "merchant-a@example.test", subject: expect.stringContaining("Customer asked for a human") });
      expect(emails[0].text).toContain("Open the conversation: https://app.example.test/conversations/test-conversation");
    },
  );

  it("emails the merchant if the platform control sender is not configured", async () => {
    setPrefs([NotificationChannel.WHATSAPP]);
    configured = false;
    await send();
    expect(whatsappAttempts).toEqual([]);
    expect(emails).toHaveLength(1);
    expect(rows).toMatchObject([
      { channel: "WHATSAPP", status: "FAILED", error: "control-number-not-configured" },
      { channel: "EMAIL", status: "SENT" },
    ]);
  });

  it("still emails the merchant when persisting the blocked WhatsApp dashboard row fails", async () => {
    setPrefs([NotificationChannel.WHATSAPP]);
    blockedReason = "window_closed";
    blockedWhatsappWriteFails = true;
    const result = await send();
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe("merchant-a@example.test");
    expect(result).toMatchObject([{ channel: "EMAIL", status: "SENT" }]);
    expect(rows).toMatchObject([{ businessId: "merchant-a", channel: "EMAIL", status: "SENT" }]);
  });

  it("distinguishes sender service failure from missing control configuration", async () => {
    setPrefs([NotificationChannel.WHATSAPP]);
    senderUnavailable = true;
    await send();
    expect(emails).toHaveLength(1);
    expect(rows).toMatchObject([
      { channel: "WHATSAPP", status: "FAILED", error: "whatsapp-service-unavailable" },
      { channel: "EMAIL", status: "SENT" },
    ]);
  });

  it("emails rate-limited owner alerts immediately instead of depending on a detached retry", async () => {
    setPrefs([NotificationChannel.WHATSAPP]);
    rateLimited = true;
    await send();
    expect(whatsappAttempts[0].opts.skipRetryEnqueue).toBe(true);
    expect(emails).toHaveLength(1);
    expect(rows).toMatchObject([
      { channel: "WHATSAPP", status: "FAILED" },
      { channel: "EMAIL", status: "SENT" },
    ]);
  });

  it("does not mark an unexpected queued result sent and still emails the owner", async () => {
    setPrefs([NotificationChannel.WHATSAPP]);
    queuedResult = true;
    await send();
    expect(emails).toHaveLength(1);
    expect(rows).toMatchObject([
      { channel: "WHATSAPP", status: "FAILED", error: "unexpected-queued-send" },
      { channel: "EMAIL", status: "SENT" },
    ]);
    expect(rows[0].sentAt).toBeNull();
  });

  it.each([
    [NotificationChannel.EMAIL, NotificationChannel.WHATSAPP],
    [NotificationChannel.WHATSAPP, NotificationChannel.EMAIL],
  ])("does not duplicate selected email when WhatsApp is blocked: %s, %s", async (...channels) => {
    setPrefs(channels);
    blockedReason = "window_closed";
    await send();
    expect(emails).toHaveLength(1);
    expect(rows.filter((row) => row.channel === "EMAIL")).toHaveLength(1);
    expect(rows.filter((row) => row.channel === "WHATSAPP")).toHaveLength(1);
  });

  it("respects email-only preferences when a caller explicitly requests WhatsApp", async () => {
    setPrefs([NotificationChannel.EMAIL]);
    await send(NotificationChannel.WHATSAPP);
    expect(whatsappAttempts).toEqual([]);
    expect(emails).toHaveLength(1);
    expect(rows).toMatchObject([
      { channel: "WHATSAPP", status: "FAILED", error: "preference-disabled" },
      { channel: "EMAIL", status: "SENT" },
    ]);
  });

  it("keeps explicit all-off preferences silent and preserves a dashboard skip record", async () => {
    setPrefs([]);
    await send(NotificationChannel.WHATSAPP);
    expect(whatsappAttempts).toEqual([]);
    expect(emails).toEqual([]);
    expect(rows).toMatchObject([{ channel: "WHATSAPP", status: "FAILED", error: "preference-disabled" }]);
  });

  it("does not override all-off preferences for automatic event delivery", async () => {
    setPrefs([]);
    await send();
    expect(whatsappAttempts).toEqual([]);
    expect(emails).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("still allows an explicit email security notice", async () => {
    businesses.get("merchant-a").notificationPrefs = { SECURITY_ALERT: [] };
    await service.send("merchant-a", NotificationType.SECURITY_ALERT, NotificationChannel.EMAIL, {
      customerPhoneHint: "***0003", attempts: 5,
    });
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe("merchant-a@example.test");
    expect(whatsappAttempts).toEqual([]);
  });

  it("uses the specific merchant owner for fallback and dashboard records", async () => {
    blockedReason = "window_closed";
    await service.send("merchant-b", NotificationType.HUMAN_TAKEOVER_REQUESTED, null, payload);
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe("merchant-b@example.test");
    expect(rows.map((row) => row.businessId)).toEqual(["merchant-b", "merchant-b"]);
  });

  it("keeps both dashboard failure records when fallback email delivery fails", async () => {
    setPrefs([NotificationChannel.WHATSAPP]);
    blockedReason = "window_closed";
    mailFails = true;
    await send();
    expect(rows).toMatchObject([
      { channel: "WHATSAPP", status: "FAILED", error: "whatsapp-policy:window_closed" },
      { channel: "EMAIL", status: "FAILED", error: "Synthetic email failure" },
    ]);
  });

  it("deduplicates saved channels before delivery and fallback", async () => {
    setPrefs([NotificationChannel.WHATSAPP, NotificationChannel.WHATSAPP]);
    blockedReason = "window_closed";
    await send();
    expect(whatsappAttempts).toHaveLength(1);
    expect(emails).toHaveLength(1);
    expect(rows).toHaveLength(2);
  });
});
