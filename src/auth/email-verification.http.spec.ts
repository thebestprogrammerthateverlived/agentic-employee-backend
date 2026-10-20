import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { FastifyAdapter, NestFastifyApplication } from "@nestjs/platform-fastify";

import { AuthController } from "./auth.controller";
import { JwtAuthGuard } from "./guards/jwt-auth.guard";
import { JwtStrategy } from "./strategies/jwt.strategy";
import { OnboardingController } from "../onboarding/onboarding.controller";
import { OnboardingService } from "../onboarding/onboarding.service";
import { TenantController } from "../tenant/tenant.controller";
import { TenantService } from "../tenant/tenant.service";
import { BrandExtractionService } from "../tenant/brand-extraction.service";
import { UsageMeteringService } from "../common/services/usage-metering.service";
import { PhoneNumberService } from "../tenant/phone-number.service";
import { BrandDocService } from "../tenant/brand-doc.service";
import { AuthService } from "./auth.service";
import { PrismaService } from "../common/services/prisma.service";

const JWT_SECRET = "email-verification-test-secret";

describe("Email verification HTTP gate", () => {
  let app: NestFastifyApplication;
  let jwt: JwtService;
  let verified: boolean;
  let prisma: Record<string, any>;

  beforeEach(async () => {
    verified = false;
    const business = { id: "business-1", ownerWhatsappVerified: false };
    prisma = {
      user: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
          where.id === "user-1"
            ? { id: "user-1", email: "owner@example.com", tokenVersion: 0 }
            : null,
        ),
      },
      organizationMember: {
        findFirst: jest.fn(async () => ({
          organization: {
            businesses: [
              {
                ...business,
                get ownerWhatsappVerified() {
                  return verified;
                },
              },
            ],
          },
        })),
      },
      business: {
        findUnique: jest.fn(
          async ({
            where,
            select,
          }: {
            where: { id: string };
            select?: Record<string, boolean>;
          }) => {
            if (where.id !== "business-1") return null;
            const record = {
              id: "business-1",
              ownerEmail: "owner@example.com",
              tokenVersion: 0,
              ownerWhatsappVerified: verified,
            };
            return select
              ? Object.fromEntries(
                  Object.entries(select)
                    .filter(([, include]) => include)
                    .map(([key]) => [key, record[key as keyof typeof record]]),
                )
              : record;
          },
        ),
      },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: "jwt" }), JwtModule.register({})],
      controllers: [AuthController, OnboardingController, TenantController],
      providers: [
        JwtAuthGuard,
        JwtStrategy,
        { provide: ConfigService, useValue: { get: () => JWT_SECRET } },
        { provide: PrismaService, useValue: prisma },
        { provide: AuthService, useValue: {} },
        {
          provide: OnboardingService,
          useValue: {
            startVerification: jest.fn().mockResolvedValue({ sent: true }),
            confirmVerification: jest.fn().mockResolvedValue({ verified: true }),
          },
        },
        {
          provide: TenantService,
          useValue: {
            getProfile: jest.fn().mockResolvedValue({ businessName: "Jane Stores" }),
            getDashboardSummary: jest.fn().mockResolvedValue({ orders: { total: 0 } }),
          },
        },
        { provide: BrandExtractionService, useValue: {} },
        { provide: UsageMeteringService, useValue: {} },
        { provide: PhoneNumberService, useValue: {} },
        { provide: BrandDocService, useValue: {} },
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    jwt = moduleRef.get(JwtService);
  });

  afterEach(async () => app.close());

  async function accessToken(sub = "user-1") {
    return jwt.signAsync(
      { sub, email: "owner@example.com", ver: 0, ownerWhatsappVerified: true },
      { secret: JWT_SECRET, expiresIn: "5m" },
    );
  }

  it("blocks protected business APIs from persisted-unverified owners while keeping onboarding and profile reachable", async () => {
    const token = await accessToken();
    const headers = { authorization: `Bearer ${token}` };

    const protectedResponse = await app.inject({
      method: "GET",
      url: "/tenant/dashboard-summary",
      headers,
    });
    expect(protectedResponse.statusCode).toBe(403);
    expect(JSON.parse(protectedResponse.payload)).toEqual(
      expect.objectContaining({
        code: "EMAIL_VERIFICATION_REQUIRED",
        message: "Verify your email to continue.",
      }),
    );

    const profile = await app.inject({ method: "GET", url: "/tenant/profile", headers });
    expect(profile.statusCode).toBe(200);
    expect(JSON.parse(profile.payload)).toEqual({ businessName: "Jane Stores" });

    const start = await app.inject({
      method: "POST",
      url: "/onboarding/verify-phone/start",
      headers,
    });
    expect(start.statusCode).toBe(200);

    const confirm = await app.inject({
      method: "POST",
      url: "/onboarding/verify-phone/confirm",
      headers: { ...headers, "content-type": "application/json" },
      payload: { code: "123456" },
    });
    expect(confirm.statusCode).toBe(200);

    const me = await app.inject({ method: "POST", url: "/auth/me", headers });
    expect(me.statusCode).toBe(200);
    expect(JSON.parse(me.payload).ownerWhatsappVerified).toBe(false);
  });

  it("still requires a valid JWT on profile and verification endpoints", async () => {
    const profile = await app.inject({ method: "GET", url: "/tenant/profile" });
    const start = await app.inject({ method: "POST", url: "/onboarding/verify-phone/start" });
    const confirm = await app.inject({
      method: "POST",
      url: "/onboarding/verify-phone/confirm",
      headers: { "content-type": "application/json" },
      payload: { code: "123456" },
    });

    expect(profile.statusCode).toBe(401);
    expect(start.statusCode).toBe(401);
    expect(confirm.statusCode).toBe(401);
  });

  it("uses persisted verification on the next request even when the same JWT has a stale claim", async () => {
    const token = await accessToken();

    const denied = await app.inject({
      method: "GET",
      url: "/tenant/dashboard-summary",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(denied.statusCode).toBe(403);

    verified = true;

    const response = await app.inject({
      method: "GET",
      url: "/tenant/dashboard-summary",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.payload)).toEqual({ orders: { total: 0 } });
  });

  it("retains access for a verified legacy business token", async () => {
    verified = true;
    const token = await accessToken("business-1");

    const response = await app.inject({
      method: "GET",
      url: "/tenant/dashboard-summary",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(response.statusCode).toBe(200);
  });

  it("blocks an unverified legacy business token", async () => {
    const token = await accessToken("business-1");

    const response = await app.inject({
      method: "GET",
      url: "/tenant/dashboard-summary",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(response.statusCode).toBe(403);
  });
});
