import { executeVerifiedTenantErasure } from "./data-deletion-erasure";

const approval = {
  supportCaseReference: "verified-case",
  operatorReference: "operator",
  proofOfAccountControlReviewed: true,
  retentionAndLegalHoldsCleared: true,
  tenantWorkPausedAndDrained: true,
  historicalSenderScopeReconciled: true,
} as const;
describe("Verified erasure historical sender scope", () => {
  function setup() {
    const delegates: Record<string, any> = {};
    const tx: any = new Proxy(
      {},
      {
        get: (_target, key: string) =>
          delegates[key] ??
          (delegates[key] = {
            deleteMany: jest.fn(async () => ({ count: 1 })),
            delete: jest.fn(async () => ({})),
            findMany: jest.fn(async () => []),
            count: jest.fn(async () => 0),
          }),
      },
    );
    tx.business.findUnique = jest.fn(async () => ({
      organizationId: null,
      whatsappPhoneNumberId: null,
    }));
    tx.whatsappPhoneAssociation.findMany.mockResolvedValue([
      { phoneNumberId: "owned-history" },
      { phoneNumberId: "shared-history" },
    ]);
    tx.whatsappPhoneAssociation.count.mockImplementation(async ({ where }: any) =>
      where.phoneNumberId === "shared-history" ? 1 : 0,
    );
    const prisma: any = { $transaction: jest.fn(async (action: any) => action(tx)) };
    const redis: any = { keys: jest.fn(async () => []), del: jest.fn() };
    return { prisma, tx, redis };
  }
  it("erases exclusively owned historical recipient state after routing fields were cleared, preserving disconnected foreign scope", async () => {
    const f = setup();
    await executeVerifiedTenantErasure(f.prisma, f.redis, "tenant-1", approval);
    expect(f.tx.phoneNumber.findMany).toHaveBeenCalledWith({
      where: { whatsappAccount: { businessId: "tenant-1" } },
      select: { phoneNumberId: true },
    });
    expect(f.tx.whatsappRecipientState.deleteMany).toHaveBeenCalledTimes(1);
    expect(f.tx.whatsappRecipientState.deleteMany).toHaveBeenCalledWith({
      where: { phoneNumberId: "owned-history" },
    });
    expect(f.tx.whatsappPhoneAssociation.count).toHaveBeenCalledWith({
      where: { phoneNumberId: "shared-history", businessId: { not: "tenant-1" } },
    });
    expect(f.tx.whatsappPhoneAssociation.deleteMany).toHaveBeenCalledWith({
      where: { businessId: "tenant-1" },
    });
  });
  it("requires historical scope reconciliation rather than silently claiming old disconnected data was covered", async () => {
    const f = setup();
    const { historicalSenderScopeReconciled, ...incomplete } = approval;
    await expect(
      executeVerifiedTenantErasure(f.prisma, f.redis, "tenant-1", incomplete as any),
    ).rejects.toThrow("review required");
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
  });
});
