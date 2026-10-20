import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";

import { RedisService } from "../common/services/redis.service";
import { GoogleConnectionService } from "../google/google-connection.service";
import { BrandExtractionResult, BrandExtractionService } from "./brand-extraction.service";

const MAX_DOC_BYTES = 30 * 1024;
const IMPORT_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], 3600) end
return count`;

/** Reads a Picker-selected native Doc and returns suggestions for the owner to review. */
@Injectable()
export class BrandDocService {
  constructor(
    private readonly google: GoogleConnectionService,
    private readonly extractor: BrandExtractionService,
    private readonly redis: RedisService,
  ) {}

  async extractFromDriveDoc(businessId: string, fileId: string): Promise<BrandExtractionResult> {
    if (typeof fileId !== "string" || !/^[a-zA-Z0-9_-]{10,255}$/.test(fileId)) {
      throw new BadRequestException("Select a valid Google Doc file ID.");
    }
    const count = Number(
      await this.redis.eval(IMPORT_LIMIT_SCRIPT, 1, `brand-doc:imports:${businessId}`),
    );
    if (count > 10)
      throw new HttpException(
        "You can import up to 10 Google Docs per hour. Please try again later.",
        HttpStatus.TOO_MANY_REQUESTS,
      );

    const { accessToken } = await this.google.getPickerSession(businessId);
    const fileUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`;
    const metadata = await this.fetchText(
      `${fileUrl}?fields=${encodeURIComponent("mimeType,trashed")}`,
      accessToken,
      8 * 1024,
    );
    let file: { mimeType?: string; trashed?: boolean };
    try {
      file = JSON.parse(metadata) as typeof file;
    } catch {
      throw new ServiceUnavailableException(
        "Google returned unreadable file metadata. Please try again.",
      );
    }
    if (file.mimeType !== "application/vnd.google-apps.document" || file.trashed) {
      throw new BadRequestException(
        "Choose a native Google Doc in Google Picker. PDFs and other file types cannot be imported.",
      );
    }
    const text = await this.fetchText(
      `${fileUrl}/export?mimeType=${encodeURIComponent("text/plain")}`,
      accessToken,
      MAX_DOC_BYTES,
    );
    if (!text.trim())
      throw new BadRequestException(
        "The selected Google Doc is empty. Add your business information and try again.",
      );
    return this.extractor.extractFromText(text);
  }

  private async fetchText(url: string, accessToken: string, maxBytes: number): Promise<string> {
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        if ([401, 403, 404].includes(response.status)) {
          throw new BadRequestException(
            "Google cannot access that Doc. Reconnect if needed, then select it again in Google Picker.",
          );
        }
        throw new ServiceUnavailableException(
          "Google could not read that document. Please try again later.",
        );
      }
      const reader = response.body?.getReader();
      if (!reader) return "";
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        while (length < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          const bounded = value.subarray(0, maxBytes - length);
          chunks.push(bounded);
          length += bounded.byteLength;
        }
        if (length === maxBytes) await reader.cancel();
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      // Keep only complete UTF-8 characters at a truncated byte boundary.
      return new TextDecoder().decode(bytes, { stream: true });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        "Google document read timed out or is unavailable. Please try again.",
      );
    }
  }
}
