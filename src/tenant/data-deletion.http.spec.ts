import { ValidationPipe } from "@nestjs/common";
import { FastifyAdapter, NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { createHmac } from "node:crypto";
import rawBody from "fastify-raw-body";
import { GlobalExceptionFilter } from "../common/filters/global-exception.filter";
import { registerMetaFormParser } from "../common/meta-form-parser";
import { DataDeletionController } from "./data-deletion.controller";
import { DataDeletionService } from "./data-deletion.service";

const secret = "synthetic-meta-secret";
const sign = (data: unknown) => {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${createHmac("sha256", secret).update(payload).digest("base64url")}.${payload}`;
};

describe("Meta privacy signed HTTP ingress", () => {
  let app: NestFastifyApplication;
  const rows = new Map<string, any>();
  const businessLookup = jest.fn(() => {
    throw new Error("ASID must never be matched to WABA");
  });
  const email = jest.fn(() => {
    throw new Error("provider down");
  });
  const prisma: any = {
    business: { findFirst: businessLookup },
    metaDataRequest: {
      upsert: jest.fn(async ({ where, create }: any) => {
        const key = JSON.stringify(where);
        if (!rows.has(key))
          rows.set(key, {
            ...create,
            status: "MANUAL_REVIEW",
            requestedAt: new Date(),
            completedAt: null,
          });
        return rows.get(key);
      }),
      findUnique: jest.fn(
        async ({ where }: any) =>
          [...rows.values()].find((row) => row.confirmationCode === where.confirmationCode) ?? null,
      ),
    },
  };
  beforeAll(async () => {
    const service = new DataDeletionService(prisma, {
      get: (name: string) =>
        (
          ({
            META_APP_SECRET: secret,
            ENCRYPTION_KEY: "synthetic-stable-key",
            FRONTEND_URL: "https://example.test",
          }) as any
        )[name],
    } as any);
    const module = await Test.createTestingModule({
      controllers: [DataDeletionController],
      providers: [
        { provide: DataDeletionService, useValue: service },
        { provide: "EmailService", useValue: { sendMail: email } },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 1024 * 1024 }),
    );
    await app.register(rawBody, {
      field: "rawBody",
      global: true,
      encoding: "utf8",
      runFirst: true,
    });
    // Match production: registering custom JSON disables Nest's automatic parser registration.
    app.useBodyParser("application/json", undefined, (_req, body, done) => {
      try {
        done(null, JSON.parse(body.toString("utf8") || "{}"));
      } catch {
        done(Object.assign(new Error("Malformed JSON"), { statusCode: 400 }), undefined);
      }
    });
    registerMetaFormParser(app.getHttpAdapter().getInstance());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new GlobalExceptionFilter(true));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => app?.close());
  beforeEach(() => {
    rows.clear();
    businessLookup.mockClear();
    email.mockClear();
  });
  const post = (signed_request: string, path = "callback") =>
    app.inject({
      method: "POST",
      url: `/data-deletion/${path}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ signed_request }).toString(),
    });
  it("durably acknowledges authentic form ingress without identity lookup or provider email, and returns safe manual status", async () => {
    const input = sign({ algorithm: "HMAC-SHA256", user_id: "123456", issued_at: 1 });
    const response = await post(input);
    expect(response.statusCode).toBe(200);
    const receipt = response.json();
    expect(receipt.confirmation_code).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.url).toBe(
      `https://example.test/data-deletion-status/${receipt.confirmation_code}`,
    );
    const status = await app.inject({
      method: "GET",
      url: `/data-deletion/status/${receipt.confirmation_code}`,
    });
    expect(status.json()).toMatchObject({
      status: "MANUAL_REVIEW",
      requestType: "DELETION",
      supportEmail: "customercare@agentic-employee.org",
    });
    expect(status.body).not.toContain("123456");
    expect(status.body).not.toContain("subjectDigest");
    expect(businessLookup).not.toHaveBeenCalled();
    expect(email).not.toHaveBeenCalled();
    expect([...rows.values()][0]).not.toHaveProperty("user_id");
  });
  it("deduplicates concurrent signed replays, but a later signed event starts manual review", async () => {
    const input = sign({ algorithm: "HMAC-SHA256", user_id: "123456", issued_at: 1 });
    const results = await Promise.all([post(input), post(input)]);
    expect(results[0].json()).toEqual(results[1].json());
    expect(rows.size).toBe(1);
    const old = [...rows.values()][0];
    old.status = "COMPLETED";
    old.completedAt = new Date();
    const later = await post(sign({ algorithm: "HMAC-SHA256", user_id: "123456", issued_at: 2 }));
    expect(later.json().confirmation_code).not.toBe(old.confirmationCode);
    expect(rows.size).toBe(2);
  });
  it("records deauthorization separately without destructive work", async () => {
    const input = sign({ algorithm: "HMAC-SHA256", user_id: "123456" });
    const deletion = await post(input);
    const deauth = await post(input, "deauthorize");
    expect(deauth.statusCode).toBe(200);
    expect(deauth.json().confirmation_code).not.toBe(deletion.json().confirmation_code);
    expect([...rows.values()].map((row) => row.requestType)).toEqual([
      "DELETION",
      "DEAUTHORIZATION",
    ]);
    expect(businessLookup).not.toHaveBeenCalled();
  });
  it.each(["bad", "a.b.c", "a.b"])(
    "rejects malformed or invalid signed input %s",
    async (input) => {
      expect([400, 403]).toContain((await post(input)).statusCode);
      expect(rows.size).toBe(0);
    },
  );
  it("rejects wrong HMAC with 403", async () => {
    const valid = sign({ algorithm: "HMAC-SHA256", user_id: "123" });
    const [signature, payload] = valid.split(".");
    const wrong = Buffer.alloc(32).toString("base64url");
    expect(signature).not.toBe(wrong);
    expect((await post(`${wrong}.${payload}`)).statusCode).toBe(403);
    expect(rows.size).toBe(0);
  });
  it.each([
    { algorithm: "SHA256", user_id: "123" },
    { algorithm: "HMAC-SHA256", user_id: {} },
    { algorithm: "HMAC-SHA256", user_id: ["123"] },
    { algorithm: "HMAC-SHA256", user_id: "" },
  ])("rejects invalid algorithm/identifier", async (data) => {
    expect((await post(sign(data))).statusCode).toBe(400);
    expect(rows.size).toBe(0);
  });
  it("rejects duplicate form fields and bounded oversized bodies", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/data-deletion/callback",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "signed_request=a&signed_request=b",
    });
    expect(response.statusCode).toBe(400);
    expect((await post("a".repeat(17000))).statusCode).toBe(413);
    expect(rows.size).toBe(0);
  });
  it("uses 415 for unsupported media type without exposing parser internals", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/data-deletion/callback",
      headers: { "content-type": "application/octet-stream" },
      payload: "secret-body",
    });
    expect(response.statusCode).toBe(415);
    expect(response.body).not.toContain("secret-body");
  });
  it("returns NOT_FOUND for an unknown public receipt", async () => {
    expect(
      (await app.inject({ method: "GET", url: "/data-deletion/status/" + "a".repeat(64) })).json(),
    ).toEqual({ status: "NOT_FOUND" });
  });
});
