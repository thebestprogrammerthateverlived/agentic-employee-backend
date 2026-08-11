import {
  createTestApp,
  parseJson,
  TestAppContext,
} from "../test/app-test-harness";

describe("Backend controller smoke routes", () => {
  let ctx: TestAppContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  it.each([
    ["health", "GET", "/health", 200],
    ["auth", "POST", "/auth/me", 401],
    ["onboarding", "POST", "/onboarding/verify-phone/start", 401],
    ["receipts", "GET", "/receipts/order/order_1", 401],
    ["payments", "GET", "/payments/status", 401],
    ["conversations", "GET", "/conversations", 401],
    ["embedded signup", "POST", "/whatsapp/embedded-signup/exchange", 401],
    ["webhook health", "GET", "/whatsapp/webhook/health", 401],
    ["whatsapp status", "GET", "/whatsapp/status", 401],
    ["shipping", "GET", "/shipping/settings", 401],
    ["inventory connect", "GET", "/inventory/connect/google-sheets/start", 401],
    ["tenant", "GET", "/tenant/profile", 401],
    ["templates", "GET", "/whatsapp/templates", 401],
    ["refunds", "GET", "/refund-requests", 401],
    ["notifications", "GET", "/notifications", 401],
    ["inventory", "GET", "/inventory", 401],
    ["orders", "GET", "/orders", 401],
    ["public order", "GET", "/public/orders/order_1/token_1", 404],
    ["payment webhook", "POST", "/webhook/payments/flutterwave", 401],
    ["shipping webhook", "POST", "/webhook/shipping/terminal", 401],
    ["data deletion status", "GET", "/data-deletion/status/missing", 200],
    [
      "google oauth callback",
      "GET",
      "/inventory/connect/google-sheets/callback",
      302,
    ],
  ])("%s route is wired through the HTTP adapter", async (_name, method, url, expected) => {
    const response = await ctx.app.inject({
      method,
      url,
      payload: method === "GET" ? undefined : {},
      headers: { "content-type": "application/json" },
    });

    expect(response.statusCode).toBe(expected);
    expect(response.statusCode).not.toBe(500);
  });

  it("keeps public data deletion status responses shaped for callers", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/data-deletion/status/missing",
    });

    expect(response.statusCode).toBe(200);
    expect(parseJson<{ status: string }>(response.payload)).toEqual({
      status: "NOT_FOUND",
    });
  });
});
