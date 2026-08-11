import {
  createTestApp,
  parseJson,
  registerDto,
  TestAppContext,
} from "../../test/app-test-harness";

describe("Tenant HTTP seam", () => {
  let ctx: TestAppContext;
  let accessToken: string;
  let businessId: string;

  beforeEach(async () => {
    ctx = await createTestApp();
    const register = await ctx.app.inject({
      method: "POST",
      url: "/auth/register",
      payload: registerDto("tenant@example.com"),
      headers: { "content-type": "application/json" },
    });
    const body = parseJson<{ accessToken: string; businessId: string }>(
      register.payload,
    );
    accessToken = body.accessToken;
    businessId = body.businessId;
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it("returns the authenticated business profile", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/tenant/profile",
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(response.statusCode).toBe(200);
    expect(parseJson<{ id: string; businessName: string }>(response.payload)).toEqual(
      expect.objectContaining({
        id: businessId,
        businessName: "Jane Stores",
      }),
    );
  });

  it("updates only the authenticated business profile", async () => {
    const response = await ctx.app.inject({
      method: "PATCH",
      url: "/tenant/profile",
      payload: {
        businessName: "Jane Updated",
        aiTone: "professional",
      },
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
    });

    expect(response.statusCode).toBe(200);
    expect(parseJson<{ id: string; businessName: string; aiTone: string }>(
      response.payload,
    )).toEqual(
      expect.objectContaining({
        id: businessId,
        businessName: "Jane Updated",
        aiTone: "professional",
      }),
    );

    const profile = await ctx.app.inject({
      method: "GET",
      url: "/tenant/profile",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(parseJson<{ businessName: string }>(profile.payload).businessName).toBe(
      "Jane Updated",
    );
  });

  it("returns dashboard and usage summaries for the authenticated business", async () => {
    const dashboard = await ctx.app.inject({
      method: "GET",
      url: "/tenant/dashboard-summary",
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(dashboard.statusCode).toBe(200);
    expect(parseJson<{ revenue: { currency: string }; orders: { total: number } }>(
      dashboard.payload,
    )).toEqual(
      expect.objectContaining({
        revenue: expect.objectContaining({ currency: "NGN" }),
        orders: expect.objectContaining({ total: 0 }),
      }),
    );

    const usage = await ctx.app.inject({
      method: "GET",
      url: "/tenant/usage/current-month",
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(usage.statusCode).toBe(200);
    expect(parseJson<{ estimatedCostUsd: number; totalTokens: number }>(
      usage.payload,
    )).toEqual(
      expect.objectContaining({
        estimatedCostUsd: 0.123,
        totalTokens: 321,
      }),
    );
  });
});
