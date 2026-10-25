import {
  createTestApp,
  parseJson,
  signMetaPayload,
  TestAppContext,
} from "../../test/app-test-harness";

describe("WhatsApp webhook HTTP seam", () => {
  let ctx: TestAppContext;
  let vendorFetch: jest.SpyInstance;

  beforeEach(async () => {
    vendorFetch = jest.spyOn(global, "fetch").mockRejectedValue(new Error("Unexpected vendor fetch"));
    ctx = await createTestApp();
  });

  afterEach(async () => {
    await ctx?.app.close();
    const fetchCalls = vendorFetch.mock.calls.length;
    vendorFetch.mockRestore();
    expect(fetchCalls).toBe(0);
  });

  it("echoes a valid Meta verification challenge", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=test_verify_token&hub.challenge=abc123",
    });

    expect(response.statusCode).toBe(200);
    expect(response.payload).toBe("abc123");
  });

  it("rejects a mismatched Meta verification token as a bad request", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123",
    });

    expect(response.statusCode).toBe(400);
  });

  it("rejects unsigned inbound delivery attempts", async () => {
    const response = await ctx.app.inject({
      method: "POST",
      url: "/webhook/whatsapp",
      payload: { object: "whatsapp_business_account", entry: [] },
      headers: { "content-type": "application/json" },
    });

    expect(response.statusCode).toBe(401);
    expect(parseJson<{ message: string }>(response.payload).message).toBe(
      "Invalid signature",
    );
  });

  it("acks signed unknown, tenant, and control inbound payloads without vendor calls", async () => {
    ctx.prisma.seedBusiness({
      id: "tenant-biz",
      ownerEmail: "tenant@example.com",
      whatsappPhoneNumberId: "tenant-pnid",
    });

    for (const phoneNumberId of ["unknown-pnid", "tenant-pnid", "control-pnid"]) {
      const raw = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba-1",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: phoneNumberId },
                  messages: [
                    {
                      id: `wamid.${phoneNumberId}`,
                      from: "2348012345678",
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      type: "text",
                      text: { body: "hello" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

      const response = await ctx.app.inject({
        method: "POST",
        url: "/webhook/whatsapp",
        payload: raw,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signMetaPayload(raw),
        },
      });

      expect(response.statusCode).toBe(200);
      expect(parseJson<{ ok: true }>(response.payload)).toEqual({ ok: true });
    }
    expect(ctx.inboundQueue.enqueueTenantDebounced).toHaveBeenCalledTimes(1);
    expect(ctx.inboundQueue.enqueue).toHaveBeenCalledTimes(1);
  });

  it("persists signed STOP, suppresses later text, and only signed START subscribes again", async () => {
    ctx.prisma.seedBusiness({
      id: "tenant-biz",
      ownerEmail: "tenant@example.com",
      whatsappPhoneNumberId: "tenant-pnid",
    });
    const baseSeconds = Math.floor(Date.now() / 1000) - 10;
    const send = (text: string, offset: number) => signedText("tenant-pnid", text, baseSeconds + offset);

    expect((await send("STOP", 0)).statusCode).toBe(200);
    expect(ctx.inboundQueue.enqueueTenantDebounced).not.toHaveBeenCalled();
    expect(ctx.inboundQueue.enqueue).not.toHaveBeenCalled();
    const identity = {
      phoneNumberId_recipientPhone: {
        phoneNumberId: "tenant-pnid",
        recipientPhone: "+2348012345678",
      },
    };
    const stopped = await ctx.prisma.whatsappRecipientState.findUnique({ where: identity });
    expect(stopped).toEqual(expect.objectContaining({
      optedOutAt: new Date(baseSeconds * 1000),
      optedInAt: null,
    }));

    expect((await send("hello again", 1)).statusCode).toBe(200);
    expect(ctx.inboundQueue.enqueueTenantDebounced).not.toHaveBeenCalled();
    const stillStopped = await ctx.prisma.whatsappRecipientState.findUnique({ where: identity });
    expect(stillStopped?.optedOutAt).toEqual(stopped?.optedOutAt);
    expect(stillStopped?.lastInboundAt).toEqual(new Date((baseSeconds + 1) * 1000));

    expect((await send("START", 2)).statusCode).toBe(200);
    expect(ctx.inboundQueue.enqueueTenantDebounced).not.toHaveBeenCalled();
    const subscribed = await ctx.prisma.whatsappRecipientState.findUnique({ where: identity });
    expect(subscribed).toEqual(expect.objectContaining({
      optedOutAt: null,
      optedInAt: new Date((baseSeconds + 2) * 1000),
    }));
    expect((await send("show products", 3)).statusCode).toBe(200);
    expect(ctx.inboundQueue.enqueueTenantDebounced).toHaveBeenCalledTimes(1);
  });

  it("keeps STOP at equal timestamps and never rewinds state for older signed events", async () => {
    const baseSeconds = Math.floor(Date.now() / 1000) - 20;
    for (const [text, offset] of [["STOP", 0], ["START", -1], ["START", 0]] as const) {
      expect((await signedText("control-pnid", text, baseSeconds + offset)).statusCode).toBe(200);
    }
    const identity = {
      phoneNumberId_recipientPhone: {
        phoneNumberId: "control-pnid",
        recipientPhone: "+2348012345678",
      },
    };
    expect(await ctx.prisma.whatsappRecipientState.findUnique({ where: identity })).toEqual(
      expect.objectContaining({
        lastInboundAt: new Date(baseSeconds * 1000),
        subscriptionChangedAt: new Date(baseSeconds * 1000),
        optedOutAt: new Date(baseSeconds * 1000),
        optedInAt: null,
      }),
    );
    for (const text of ["START", "STOP", "START"]) {
      expect((await signedText("control-pnid", text, baseSeconds + 1)).statusCode).toBe(200);
    }
    expect(await ctx.prisma.whatsappRecipientState.findUnique({ where: identity })).toEqual(
      expect.objectContaining({
        lastInboundAt: new Date((baseSeconds + 1) * 1000),
        subscriptionChangedAt: new Date((baseSeconds + 1) * 1000),
        optedOutAt: new Date((baseSeconds + 1) * 1000),
        optedInAt: null,
      }),
    );
    expect(ctx.inboundQueue.enqueue).not.toHaveBeenCalled();
    expect(ctx.inboundQueue.enqueueTenantDebounced).not.toHaveBeenCalled();
  });

  it("keeps one tenant conversation and its newest customer timestamp for delayed deliveries", async () => {
    ctx.prisma.seedBusiness({
      id: "tenant-biz",
      ownerEmail: "tenant@example.com",
      whatsappPhoneNumberId: "tenant-pnid",
    });
    const baseSeconds = Math.floor(Date.now() / 1000) - 10;
    expect((await signedText("tenant-pnid", "newer enquiry", baseSeconds)).statusCode).toBe(200);
    expect((await signedText("tenant-pnid", "delayed enquiry", baseSeconds - 1)).statusCode).toBe(200);
    const first = await ctx.prisma.conversation.upsert.mock.results[0].value;
    const second = await ctx.prisma.conversation.upsert.mock.results[1].value;
    expect(second.id).toBe(first.id);
    expect(await ctx.prisma.conversation.findUnique({ where: { id: first.id } })).toEqual(
      expect.objectContaining({
        channel: "WHATSAPP",
        phoneNumberId: "tenant-pnid",
        customerRef: "+2348012345678",
        lastCustomerMessageAt: new Date(baseSeconds * 1000),
      }),
    );
    expect(ctx.inboundQueue.enqueueTenantDebounced).toHaveBeenCalledTimes(2);
  });

  async function signedText(phoneNumberId: string, text: string, seconds: number) {
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "waba-1", changes: [{
        field: "messages",
        value: {
          metadata: { phone_number_id: phoneNumberId },
          messages: [{
            id: `wamid.${phoneNumberId}.${seconds}.${text}`,
            from: "2348012345678",
            timestamp: String(seconds),
            type: "text",
            text: { body: text },
          }],
        },
      }] }],
    });
    return ctx.app.inject({
      method: "POST",
      url: "/webhook/whatsapp",
      payload: raw,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signMetaPayload(raw),
      },
    });
  }
});
