import { ConfigService } from "@nestjs/config";
import { EnvConfig } from "../common/config/env.config";
import { GoogleSheetsInventorySource } from "./google-sheets-inventory.source";
import { InventoryConnectController } from "./inventory-connect.controller";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
describe("Picker inventory selection safety", () => {
  let controller: InventoryConnectController;
  let business: any;
  let fetchMock: jest.SpyInstance;
  let cache: Map<string, string>;
  let prisma: any;
  let source: GoogleSheetsInventorySource;
  beforeEach(() => {
    business = {
      googleRefreshTokenEnc: "encrypted",
      googleSheetId: "working-sheet-123",
      googleSheetColumnMap: { name: "A", price: "B" },
      inventoryMode: "EXTERNAL_GOOGLE_SHEETS",
    };
    cache = new Map([["inventory:gsheets:seller-a", "old rows"]]);
    prisma = {
      business: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === "seller-a" ? business : null,
        ),
        update: jest.fn(async ({ data }: any) => Object.assign(business, data)),
      },
    };
    const redis: any = {
      get: async (key: string) => cache.get(key) ?? null,
      set: async (key: string, value: string) => {
        cache.set(key, value);
        return "OK";
      },
    };
    const google: any = {
      getPickerSession: async () => ({
        accessToken: "access",
        expiresAt: new Date().toISOString(),
      }),
      getAccessSession: async () => ({
        accessToken: "access",
        scopes: ["https://www.googleapis.com/auth/drive.file"],
      }),
      invalidateCaches: async (businessId: string) => {
        cache.delete(`inventory:gsheets:${businessId}`);
      },
    };
    const config = new ConfigService<EnvConfig, true>({
      NODE_ENV: "production",
    });
    source = new GoogleSheetsInventorySource(
      prisma,
      redis,
      google,
      {} as any,
      config,
    );
    controller = new InventoryConnectController(
      config,
      {} as any,
      source,
      {} as any,
      prisma,
      {} as any,
      google,
      redis,
    );
    fetchMock = jest.spyOn(globalThis, "fetch");
  });
  afterEach(() => jest.restoreAllMocks());

  it("does not expose Google provider diagnostics through a successful response body", async () => {
    fetchMock.mockResolvedValue(
      json(
        { error: { message: "private provider payload access_token=secret" } },
        403,
      ),
    );
    const result = await controller.saveSheet("seller-a", {
      sheetId: "invalid-sheet-123",
    });
    expect(result.ok).toBe(false);
    expect(result.reason).not.toMatch(/private provider|access_token|secret/);
    expect(result.reason).toMatch(/try again|select|choose/i);
  });

  it("does not expose provider diagnostics in inventory health results", async () => {
    fetchMock.mockResolvedValue(
      json(
        { error: { message: "private provider payload access_token=secret" } },
        403,
      ),
    );
    const result = await source.healthCheck("seller-a");
    expect(result.ok).toBe(false);
    expect(result.reason).not.toMatch(/private provider|access_token|secret/);
  });

  it("keeps actionable sheet-column validation messages", async () => {
    fetchMock.mockResolvedValue(json({ values: [["Name"], ["Rice"]] }));
    const result = await controller.saveSheet("seller-a", {
      sheetId: "missing-price-123",
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/price/);
  });

  it("detects columns from the newly selected sheet instead of carrying old positions", async () => {
    fetchMock.mockResolvedValue(
      json({
        values: [
          ["Price", "Category", "Name"],
          ["100", "Food", "Rice"],
        ],
      }),
    );
    await expect(
      controller.saveSheet("seller-a", { sheetId: "new-sheet-123" }),
    ).resolves.toEqual({
      ok: true,
    });
    expect(business.googleSheetId).toBe("new-sheet-123");
    expect(business.googleSheetColumnMap).toEqual({
      name: "C",
      price: "A",
      category: "B",
    });
    expect(cache.has("inventory:gsheets:seller-a")).toBe(false);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      "/new-sheet-123/values/",
    );
  });

  it.each([
    [403, { error: { message: "Permission denied" } }],
    [
      200,
      {
        values: [
          ["Category", "Name"],
          ["Food", "Rice"],
        ],
      },
    ],
  ])(
    "preserves the working selection and rows on invalid candidate (%s)",
    async (status, body) => {
      fetchMock.mockResolvedValue(json(body, status));
      await expect(
        controller.saveSheet("seller-a", { sheetId: "invalid-sheet-123" }),
      ).resolves.toMatchObject({ ok: false });
      expect(business.googleSheetId).toBe("working-sheet-123");
      expect(business.googleSheetColumnMap).toEqual({ name: "A", price: "B" });
      expect(cache.get("inventory:gsheets:seller-a")).toBe("old rows");
      expect(prisma.business.update).not.toHaveBeenCalled();
    },
  );
});
