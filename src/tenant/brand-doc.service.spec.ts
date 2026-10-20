import { BrandDocService } from "./brand-doc.service";
import { validate } from "class-validator";
import { ImportBrandDocDto } from "./dto/import-brand-doc.dto";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
describe("BrandDocService Picker import", () => {
  let service: BrandDocService;
  let fetchMock: jest.SpyInstance;
  let google: any;
  let extractor: any;
  let redis: any;
  beforeEach(() => {
    google = {
      getPickerSession: jest.fn(async () => ({
        accessToken: "tenant-token",
        expiresAt: new Date().toISOString(),
      })),
    };
    extractor = { extractFromText: jest.fn(async (text: string) => ({ aiGreeting: text })) };
    redis = { eval: jest.fn(async () => 1) };
    service = new BrandDocService(google, extractor, redis);
    fetchMock = jest.spyOn(globalThis, "fetch");
  });
  afterEach(() => jest.restoreAllMocks());

  it("validates native Google Docs metadata before exporting and returns review suggestions only", async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({ mimeType: "application/vnd.google-apps.document", trashed: false }),
      )
      .mockResolvedValueOnce(new Response("Welcome to our shop"));
    await expect(service.extractFromDriveDoc("seller-a", "native-document-123")).resolves.toEqual({
      aiGreeting: "Welcome to our shop",
    });
    expect(google.getPickerSession).toHaveBeenCalledWith("seller-a");
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      "/native-document-123?fields=mimeType%2Ctrashed",
    );
    expect(String(fetchMock.mock.calls[1][0])).toContain(
      "/native-document-123/export?mimeType=text%2Fplain",
    );
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer tenant-token");
  });

  it.each(["application/pdf", "application/vnd.google-apps.spreadsheet"])(
    "rejects non-native-Doc MIME %s before export",
    async (mimeType) => {
      fetchMock.mockResolvedValueOnce(json({ mimeType, trashed: false }));
      await expect(service.extractFromDriveDoc("seller-a", "wrong-document-123")).rejects.toThrow(
        /native Google Doc/i,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(extractor.extractFromText).not.toHaveBeenCalled();
    },
  );

  it("bounds the export stream before extraction without downloading the full document", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("a".repeat(40_000)));
      },
      cancel() {
        cancelled = true;
      },
    });
    fetchMock
      .mockResolvedValueOnce(json({ mimeType: "application/vnd.google-apps.document" }))
      .mockResolvedValueOnce(new Response(stream));
    const result = await service.extractFromDriveDoc("seller-a", "native-document-123");
    expect(result.aiGreeting).toHaveLength(30 * 1024);
    expect(cancelled).toBe(true);
  });

  it("rejects unavailable per-file access with a useful selection error", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { message: "not found" } }, 404));
    await expect(service.extractFromDriveDoc("seller-a", "native-document-123")).rejects.toThrow(
      /select|Picker/i,
    );
    expect(extractor.extractFromText).not.toHaveBeenCalled();
  });

  it("rate-limits tenant imports before any external requests", async () => {
    redis.eval.mockResolvedValueOnce(11);
    await expect(
      service.extractFromDriveDoc("seller-a", "native-document-123"),
    ).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["https://docs.google.com/document/d/native-document-123/edit", "../etc/passwd", ""])(
    "rejects invalid raw file IDs: %s",
    async (fileId) => {
      const dto = Object.assign(new ImportBrandDocDto(), { fileId });
      expect((await validate(dto)).length).toBeGreaterThan(0);
      await expect(service.extractFromDriveDoc("seller-a", fileId)).rejects.toThrow(/file|ID/i);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});
