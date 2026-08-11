import {
  createTestApp,
  parseJson,
  registerDto,
  TestAppContext,
} from "../../test/app-test-harness";

describe("Auth HTTP seam", () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    ctx = await createTestApp();
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it("lets a business owner register and log in through the public API", async () => {
    const register = await ctx.app.inject({
      method: "POST",
      url: "/auth/register",
      payload: registerDto(),
      headers: { "content-type": "application/json" },
    });

    expect(register.statusCode).toBe(201);
    expect(register.headers["set-cookie"]).toEqual(
      expect.arrayContaining([expect.stringContaining("refresh_token=")]),
    );
    expect(parseJson<{ accessToken: string; businessId: string }>(register.payload)).toEqual({
      accessToken: expect.any(String),
      businessId: expect.any(String),
    });

    const login = await ctx.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "owner@example.com", password: "correct horse battery" },
      headers: { "content-type": "application/json" },
    });

    expect(login.statusCode).toBe(200);
    expect(login.headers["set-cookie"]).toEqual(
      expect.arrayContaining([expect.stringContaining("refresh_token=")]),
    );
    expect(parseJson<{ accessToken: string; businessId: string }>(login.payload)).toEqual({
      accessToken: expect.any(String),
      businessId: expect.any(String),
    });
  });

  it("rejects bad owner credentials without leaking account details", async () => {
    await ctx.app.inject({
      method: "POST",
      url: "/auth/register",
      payload: registerDto(),
      headers: { "content-type": "application/json" },
    });

    const response = await ctx.app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "owner@example.com", password: "wrong-password" },
      headers: { "content-type": "application/json" },
    });

    expect(response.statusCode).toBe(401);
    expect(parseJson<{ message: string }>(response.payload).message).toBe(
      "Invalid credentials",
    );
  });

  it("rejects refresh without a cookie but accepts logout as a cookie clear", async () => {
    const refresh = await ctx.app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: {},
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3001",
      },
    });

    expect(refresh.statusCode).toBe(401);
    expect(parseJson<{ message: string }>(refresh.payload).message).toBe(
      "No refresh token",
    );

    const logout = await ctx.app.inject({
      method: "POST",
      url: "/auth/logout",
      payload: {},
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3001",
      },
    });

    expect(logout.statusCode).toBe(200);
    expect(logout.headers["set-cookie"]).toEqual(
      expect.arrayContaining([expect.stringContaining("refresh_token=;")]),
    );
    expect(parseJson<{ ok: true }>(logout.payload)).toEqual({ ok: true });
  });
});
