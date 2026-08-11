import {
  createTestApp,
  parseJson,
  signMetaPayload,
  TestAppContext,
} from "../../test/app-test-harness";

describe("WhatsApp webhook HTTP seam", () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    ctx = await createTestApp();
  });

  afterEach(async () => {
    await ctx.app.close();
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
  });
});
