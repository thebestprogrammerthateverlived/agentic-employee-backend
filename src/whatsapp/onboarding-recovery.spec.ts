import { ConflictException } from "@nestjs/common";
import { OnboardingService } from "./onboarding.service";
import { EmbeddedSignupController } from "./embedded-signup.controller";

const baseAttempt = {
  id: "attempt-1",
  esVersion: "v4",
  businessId: "business-1",
  tokenEnc: "encrypted-token",
  wabaId: "waba-1",
  phoneNumberId: "phone-1",
  requestedMode: "coexistence",
  verifiedMode: "coexistence",
  exchangeSteps: {
    resolve_phone: { status: "done", at: "2026-01-01T00:00:00.000Z" },
    verify_mode: { status: "done", at: "2026-01-01T00:00:00.000Z" },
    subscribe: { status: "done", at: "2026-01-01T00:00:00.000Z" },
    register: { status: "done", at: "2026-01-01T00:00:00.000Z" },
    fetch_info: { status: "done", at: "2026-01-01T00:00:00.000Z" },
    persist: { status: "done", at: "2026-01-01T00:00:00.000Z" },
  },
  pinHash: null,
  platformType: null,
  isOnBizApp: false,
};

function makeService(
  options: {
    attempt?: any;
    existingCredentials?: { phoneNumberId: string } | null;
    cap?: number;
    count?: string | null;
    isLive?: boolean;
    failTransitionOnce?: boolean;
    failCounter?: boolean;
    existingSync?: boolean;
  } = {},
) {
  let attemptRecord = options.attempt ? structuredClone(options.attempt) : null;
  let transitionFailed = false;
  const prisma: any = {
    $transaction: jest.fn(async (run: (tx: any) => Promise<unknown>) => run(prisma)),
    onboardingAttempt: {
      findFirst: jest.fn().mockImplementation(async () => attemptRecord),
      create: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
        attemptRecord = { ...data, id: "attempt-new", businessId: "business-1" };
        return attemptRecord;
      }),
      update: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
        attemptRecord = { ...attemptRecord, ...data };
        return attemptRecord;
      }),
      updateMany: jest.fn(async ({ where, data }: { where: any; data: any }) => {
        if (typeof where.id !== "string" || attemptRecord?.id !== where.id) return { count: 0 };
        const actual = attemptRecord.completedAt?.getTime() ?? null;
        const expected = where.completedAt?.getTime() ?? null;
        if (actual !== expected) return { count: 0 };
        attemptRecord = { ...attemptRecord, ...data };
        return { count: 1 };
      }),
    },
    business: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue({
        id: "business-1",
        whatsappDisplayPhone: "+1 555 0100",
        whatsappDisplayName: "Mercy Shop",
      }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        setupFeePaidAt: null,
        isLive: options.isLive ?? false,
      }),
      update: jest.fn().mockResolvedValue(undefined),
    },
    whatsappAccount: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "wa-1" }),
    },
    phoneNumber: {
      upsert: jest.fn().mockResolvedValue(undefined),
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    coexistenceSync: {
      findFirst: jest.fn(async () => (options.existingSync ? { id: "sync-existing" } : null)),
    },
  };
  const meta = {
    exchangeCodeForToken: jest.fn().mockResolvedValue({ accessToken: "fresh-token" }),
    getPhoneNumberInfo: jest.fn().mockResolvedValue({
      display_phone_number: "+1 555 0100",
      verified_name: "Mercy Shop",
      quality_rating: "GREEN",
      is_on_biz_app: false,
      platform_type: "CLOUD_API",
    }),
    subscribeApp: jest.fn().mockResolvedValue(undefined),
    registerPhoneNumber: jest.fn().mockResolvedValue(undefined),
    getPhoneNumbersForWaba: jest.fn().mockResolvedValue([{ id: "phone-1" }]),
  };
  const leases = new Map<string, string>();
  const redis = {
    get: jest.fn().mockResolvedValue(options.count ?? null),
    exists: jest.fn().mockResolvedValue(0),
    incr: jest.fn().mockResolvedValue(1),
    set: jest.fn(async (key: string, claim: string) => {
      if (leases.has(key)) return null;
      leases.set(key, claim);
      return "OK";
    }),
    eval: jest.fn(async (_script: string, keys: number, key: string, claim: string) => {
      if (keys === 1) {
        if (leases.get(key) !== claim) return 0;
        leases.delete(key);
        return 1;
      }
      if (options.failCounter) throw new Error("redis unavailable");
      return 1;
    }),
    sadd: jest.fn().mockResolvedValue(1),
  };
  const encryption = {
    encrypt: jest.fn((value: string) => `enc:${value}`),
    decrypt: jest.fn(() => "access-token"),
  };
  const status = {
    invalidateCache: jest.fn().mockResolvedValue(undefined),
    hashPin: jest.fn(() => "hashed-pin"),
  };
  const stateMachine = {
    transition: jest.fn().mockImplementation(async () => {
      if (options.failTransitionOnce && !transitionFailed) {
        transitionFailed = true;
        throw new Error("state transition unavailable");
      }
    }),
  };
  const resolver = {
    getCredentialsForBusiness: jest.fn().mockResolvedValue(options.existingCredentials ?? null),
  };
  const config = { get: jest.fn(() => options.cap ?? 0) };
  const coexistence = { initSync: jest.fn(async () => undefined) };
  const service = new OnboardingService(
    prisma as never,
    encryption as never,
    meta as never,
    status as never,
    redis as never,
    resolver as never,
    stateMachine as never,
    coexistence as never,
    config as never,
  );
  return {
    service,
    prisma,
    meta,
    redis,
    stateMachine,
    resolver,
    coexistence,
    getAttempt: () => attemptRecord,
  };
}

describe("WhatsApp onboarding recovery", () => {
  it.each(["CANCEL", "ERROR"] as const)(
    "does not let a fresh popup %s cancel an older saved authorization",
    async (event) => {
      const saved: any = { ...structuredClone(baseAttempt), completedAt: null, steps: [] };
      const rows = [saved];
      const prisma = {
        onboardingAttempt: {
          findFirst: async ({ where }: any) =>
            rows.find((row) => Object.entries(where).every(([key, value]) => row[key] === value)) ??
            null,
          create: async ({ data }: any) => {
            rows.push({ id: "new-session", tokenEnc: null, ...data });
          },
          update: async ({ where, data }: any) => {
            Object.assign(
              rows.find((row) => row.id === where.id),
              data,
            );
          },
        },
      };
      const controller = new EmbeddedSignupController(prisma as never, {} as never);
      await controller.recordStep("business-1", { event, currentStep: null });
      expect(saved.completedAt).toBeNull();
      expect(saved.steps).toEqual([]);
      expect(rows[1].steps[0].event).toBe(event);
      expect(rows[1].completedAt).toBeInstanceOf(Date);
    },
  );

  it("uses a newly submitted OAuth code instead of silently reusing a stale attempt token", async () => {
    const attempt = { ...baseAttempt, exchangeSteps: {} };
    const { service, meta, prisma } = makeService({
      attempt,
      existingCredentials: { phoneNumberId: "phone-1" },
    });

    const result = await service.exchange("business-1", {
      code: "new-oauth-code",
      wabaId: "waba-1",
      phoneNumberId: "phone-1",
      mode: "coexistence",
    });

    expect(meta.exchangeCodeForToken).toHaveBeenCalledWith("new-oauth-code");
    expect(result.success).toBe(true);
    expect(result.phoneNumber).toBe("+1 555 0100");
    expect(prisma.onboardingAttempt.create).toHaveBeenCalledTimes(1);
    expect(prisma.onboardingAttempt.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "attempt-1" } }),
    );
    expect(prisma.onboardingAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ businessId: "business-1", id: { not: "attempt-new" } }),
        data: expect.not.objectContaining({ tokenEnc: expect.anything() }),
      }),
    );
  });

  it("finishes state transitions when retrying an attempt whose persist step was saved before a failure", async () => {
    const attempt = { ...baseAttempt };
    const { service, stateMachine, getAttempt } = makeService({ attempt });

    const result = await service.resume("business-1");

    expect(result.success).toBe(true);
    expect(stateMachine.transition).toHaveBeenCalledWith("business-1", "WA_CONNECTED");
    expect(getAttempt()?.completedAt).toBeInstanceOf(Date);
  });

  it("does not transition a LIVE business back to WA_CONNECTED during recovery", async () => {
    const attempt = {
      ...baseAttempt,
      exchangeSteps: {
        ...baseAttempt.exchangeSteps,
        persist: { status: "failed", at: "2026-01-02T00:00:00.000Z" },
      },
    };
    const { service, stateMachine } = makeService({ attempt, isLive: true });

    await service.resume("business-1");

    expect(stateMachine.transition).not.toHaveBeenCalledWith("business-1", "WA_CONNECTED");
  });

  it("exposes and resumes a legacy attempt completed before its finalization failed", async () => {
    const legacyAttempt = {
      ...baseAttempt,
      completedAt: new Date("2026-01-02T00:00:00.000Z"),
      exchangeSteps: {
        ...baseAttempt.exchangeSteps,
        persist: {
          status: "failed",
          at: "2026-01-02T00:00:00.000Z",
          error: "state transition failed",
        },
      },
    };
    const { service, stateMachine, prisma } = makeService({ attempt: legacyAttempt });

    expect(await service.getIncompleteAttempt("business-1")).toMatchObject({ id: "attempt-1" });
    const result = await service.resume("business-1");

    expect(result.success).toBe(true);
    expect(stateMachine.transition).toHaveBeenCalledWith("business-1", "WA_CONNECTED");
    expect(prisma.onboardingAttempt.findFirst).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: expect.objectContaining({ businessId: "business-1" }) }),
    );
  });

  it("keeps a failed finalization resumable and retains fetched display details on retry", async () => {
    const attempt = {
      ...baseAttempt,
      completedAt: null,
      exchangeSteps: {
        ...baseAttempt.exchangeSteps,
        persist: { status: "failed", at: "2026-01-02T00:00:00.000Z" },
      },
    };
    const { service, stateMachine, getAttempt, redis } = makeService({
      attempt,
      failTransitionOnce: true,
      cap: 1,
    });

    await expect(service.resume("business-1")).rejects.toThrow("state transition unavailable");
    const result = await service.resume("business-1");

    expect(result).toMatchObject({
      success: true,
      phoneNumber: "+1 555 0100",
      displayName: "Mercy Shop",
      qualityRating: "GREEN",
    });
    expect(stateMachine.transition).toHaveBeenCalledTimes(2);
    expect(redis.eval.mock.calls.filter(call => call[1] === 2)).toHaveLength(1);
    expect(getAttempt()?.completedAt).toBeInstanceOf(Date);
  });

  it("returns completed connection success when the non-critical quota counter fails", async () => {
    const { service, redis } = makeService({
      attempt: { ...baseAttempt, completedAt: null },
      cap: 1,
      failCounter: true,
    });

    await expect(service.resume("business-1")).resolves.toMatchObject({ success: true });
    expect(redis.eval.mock.calls.filter(call => call[1] === 2)).toHaveLength(1);
  });

  it("does not enforce an implicit ten-connection cap when the local cap is unset", async () => {
    const { service, redis } = makeService({ count: "10" });
    redis.get.mockImplementation(async (key: string) =>
      key === "platform:meta_verified" ? "1" : "10",
    );

    await expect((service as any).enforceOnboardingCap()).resolves.toBeUndefined();
  });

  it.each(["CANCEL", "ERROR"])(
    "does not expose a terminal %s attempt for resume",
    async (event) => {
      const attempt = {
        ...baseAttempt,
        completedAt: new Date("2026-01-02T00:00:00.000Z"),
        steps: [{ event }],
        exchangeSteps: {
          ...baseAttempt.exchangeSteps,
          persist: { status: "failed", at: "2026-01-02T00:00:00.000Z" },
        },
      };
      const { service } = makeService({ attempt });

      await expect(service.getIncompleteAttempt("business-1")).resolves.toBeNull();
      await expect(service.resume("business-1")).rejects.toThrow();
    },
  );

  it("does not let a Redis platform verification flag remove a configured local quota", async () => {
    const { service, redis } = makeService({ cap: 2, count: "2" });
    redis.get.mockImplementation(async (key: string) =>
      key === "platform:meta_verified" ? "1" : "2",
    );

    await expect((service as any).enforceOnboardingCap()).rejects.toBeInstanceOf(ConflictException);
  });

  it("enforces an explicitly configured cap before exchanging a token-free session row", async () => {
    const { service, meta } = makeService({
      cap: 2,
      count: "2",
      attempt: { ...baseAttempt, tokenEnc: null, wabaId: null, completedAt: null },
    });
    await expect(
      service.exchange("business-1", {
        code: "new-code",
        wabaId: "waba-1",
        phoneNumberId: "phone-1",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(meta.exchangeCodeForToken).not.toHaveBeenCalled();
  });

  it.each(["SUBMIT", "CANCEL"])(
    "keeps the prior authorization resumable after a token-free %s session",
    async (event) => {
      const older = {
        ...baseAttempt,
        completedAt: new Date("2026-01-01"),
        exchangeSteps: {
          ...baseAttempt.exchangeSteps,
          persist: { status: "failed", at: "2026-01-01" },
        },
      };
      const newer = {
        ...baseAttempt,
        id: "session-new",
        tokenEnc: null,
        wabaId: null,
        steps: [{ event }],
      };
      const { service, prisma, meta } = makeService({ attempt: older });
      prisma.onboardingAttempt.findFirst.mockImplementation(
        async ({ where }: any) =>
          [newer, older].find((row) =>
            Object.entries(where).every(([key, value]: any) =>
              value && typeof value === "object" && "not" in value
                ? (row as any)[key] !== value.not
                : (row as any)[key] === value,
            ),
          ) ?? null,
      );
      meta.exchangeCodeForToken.mockRejectedValueOnce(new Error("Meta exchange unavailable"));
      await expect(
        service.exchange("business-1", {
          code: "new-code",
          wabaId: "waba-new",
          phoneNumberId: "phone-new",
        }),
      ).rejects.toThrow("Meta exchange unavailable");
      await expect(service.getIncompleteAttempt("business-1")).resolves.toMatchObject({
        id: "attempt-1",
      });
      await expect(service.resume("business-1")).resolves.toMatchObject({ attemptId: "attempt-1" });
    },
  );

  it("never copies the previous phone identity when the selected phone has no display name", async () => {
    const { service, meta, prisma } = makeService({
      attempt: {
        ...baseAttempt,
        exchangeSteps: { ...baseAttempt.exchangeSteps, persist: { status: "failed" } },
      },
    });
    meta.getPhoneNumberInfo.mockResolvedValueOnce({
      display_phone_number: "+1 555 0200",
      quality_rating: "GREEN",
    } as never);
    const result = await service.resume("business-1");
    expect(result.phoneNumber).toBe("+1 555 0200");
    expect(result.displayName).toBeNull();
    expect(prisma.business.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          whatsappDisplayName: null,
          whatsappDisplayPhone: "+1 555 0200",
        }),
      }),
    );
  });

  it("does not restart an existing coexistence sync when repairing a legacy finalization failure", async () => {
    const { service, coexistence } = makeService({
      existingSync: true,
      attempt: {
        ...baseAttempt,
        completedAt: new Date("2026-01-01"),
        esCompletedAt: new Date("2025-12-31"),
        exchangeSteps: {
          ...baseAttempt.exchangeSteps,
          persist: { status: "failed", at: "2026-01-01" },
        },
      },
    });
    await expect(service.resume("business-1")).resolves.toMatchObject({ success: true });
    expect(coexistence.initSync).not.toHaveBeenCalled();
  });

  it("claims completion side effects once when two resume requests overlap", async () => {
    const { service, coexistence, redis, getAttempt } = makeService({
      cap: 2,
      attempt: { ...baseAttempt, completedAt: null },
    });
    const results = await Promise.allSettled([service.resume("business-1"), service.resume("business-1")]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(getAttempt()?.completedAt).toBeInstanceOf(Date);
    expect(coexistence.initSync).toHaveBeenCalledTimes(1);
    expect(redis.eval.mock.calls.filter(call => call[1] === 2)).toHaveLength(1);
  });

  it("does not resurrect an older failed attempt after a newer authorization completed successfully", async () => {
    const { service } = makeService({ attempt: { ...baseAttempt, completedAt: new Date() } });
    await expect(service.getIncompleteAttempt("business-1")).resolves.toBeNull();
    await expect(service.resume("business-1")).rejects.toThrow("No incomplete onboarding");
  });
});
