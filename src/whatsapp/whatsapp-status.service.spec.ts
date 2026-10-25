import { WhatsappStatusService } from "./whatsapp-status.service";

describe("WhatsApp disconnect authorization clearing", () => {
  function setup() {
    const events: string[] = [];
    const operation = (name: string) =>
      jest.fn(async () => {
        events.push(name);
        return {};
      });
    const prisma: any = {
      business: {
        findUnique: jest.fn(async () => ({
          id: "tenant-1",
          whatsappPhoneNumberId: "legacy-phone",
        })),
        update: operation("business"),
      },
      onboardingAttempt: { updateMany: operation("attempts") },
      whatsappPhoneAssociation: { createMany: operation("inventory") },
      phoneNumber: {
        findMany: jest.fn(async () => [{ phoneNumberId: "bound-phone" }]),
        deleteMany: operation("phones"),
      },
      whatsappAccount: { deleteMany: operation("accounts") },
      $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
    };
    const redis: any = {
      set: jest.fn(async () => "OK"),
      del: jest.fn(async () => 1),
      eval: jest.fn(async () => 1),
    };
    const meta: any = {
      unsubscribeApp: jest.fn(async () => {
        events.push("provider");
        throw new Error("upstream failed with sensitive token");
      }),
    };
    const resolver: any = {
      getCredentialsForBusiness: jest.fn(async () => ({
        wabaId: "waba",
        token: "secret",
        connectionMode: "FULL_MIGRATION",
      })),
    };
    const state: any = { transitionOnDisconnect: jest.fn(async () => "WA_VERIFIED") };
    return {
      events,
      prisma,
      redis,
      meta,
      resolver,
      service: new WhatsappStatusService(prisma, redis, {} as any, meta, resolver, state),
    };
  }
  it("clears all local and pending token copies before a failed unsubscribe", async () => {
    const f = setup();
    await expect(f.service.disconnect("tenant-1")).resolves.toEqual({ success: true });
    expect(f.prisma.business.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "tenant-1" },
        data: expect.objectContaining({
          isLive: false,
          whatsappTokenEnc: null,
          whatsappPhoneNumberId: null,
        }),
      }),
    );
    expect(f.prisma.onboardingAttempt.updateMany).toHaveBeenCalledWith({
      where: { businessId: "tenant-1" },
      data: expect.objectContaining({
        tokenEnc: null,
        pinHash: null,
        completedAt: expect.any(Date),
      }),
    });
    expect(f.events.indexOf("provider")).toBeGreaterThan(f.events.indexOf("attempts"));
    expect(f.redis.set).toHaveBeenCalledWith(
      "whatsapp:facebook-activation:tenant-1",
      expect.any(String),
      "EX",
      300,
      "NX",
    );
    expect(f.redis.eval).toHaveBeenCalled();
    expect(f.prisma.whatsappPhoneAssociation.createMany).toHaveBeenCalledWith({
      data: [
        { businessId: "tenant-1", phoneNumberId: "bound-phone" },
        { businessId: "tenant-1", phoneNumberId: "legacy-phone" },
      ],
      skipDuplicates: true,
    });
    expect(f.events.indexOf("inventory")).toBeLessThan(f.events.indexOf("phones"));
    expect(f.prisma).not.toHaveProperty("whatsappRecipientState"); // no ordinary-disconnect suppression deletion
  });
  it("does not race activation or clear credentials while another activation holds its lease", async () => {
    const f = setup();
    f.redis.set.mockResolvedValue(null);
    await expect(f.service.disconnect("tenant-1")).rejects.toMatchObject({ status: 409 });
    expect(f.prisma.business.update).not.toHaveBeenCalled();
    expect(f.meta.unsubscribeApp).not.toHaveBeenCalled();
  });
  it("still disables locally when stale credentials cannot be decrypted", async () => {
    const f = setup();
    f.resolver.getCredentialsForBusiness.mockRejectedValue(new Error("bad ciphertext"));
    await expect(f.service.disconnect("tenant-1")).resolves.toEqual({ success: true });
    expect(f.prisma.onboardingAttempt.updateMany).toHaveBeenCalled();
    expect(f.meta.unsubscribeApp).not.toHaveBeenCalled();
  });
  it("never unsubscribes coexistence assets and clears pending authorization copies", async () => {
    const f = setup();
    f.resolver.getCredentialsForBusiness.mockResolvedValue({ connectionMode: "COEXISTENCE" });
    await f.service.disconnect("tenant-1");
    expect(f.meta.unsubscribeApp).not.toHaveBeenCalled();
    expect(f.prisma.onboardingAttempt.updateMany).toHaveBeenCalled();
  });
});
