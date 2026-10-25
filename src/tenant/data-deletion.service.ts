import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as crypto from "node:crypto";
import { EnvConfig } from "../common/config/env.config";
import { PrismaService } from "../common/services/prisma.service";
export type MetaRequestType = "DELETION" | "DEAUTHORIZATION";
@Injectable()
export class DataDeletionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}
  private parseSignedRequest(input: string): string {
    const secret = this.config.get("META_APP_SECRET", { infer: true });
    if (!secret) throw new ServiceUnavailableException("Callback verification unavailable");
    if (
      typeof input !== "string" ||
      input.length > 16384 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(input)
    )
      throw new BadRequestException("Malformed signed_request");
    const [signature, payload] = input.split(".");
    const sig = Buffer.from(signature, "base64url");
    if (
      sig.toString("base64url") !== signature ||
      Buffer.from(payload, "base64url").toString("base64url") !== payload
    )
      throw new BadRequestException("Malformed base64url encoding");
    const expected = crypto.createHmac("sha256", secret).update(payload).digest();
    if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected))
      throw new ForbiddenException("Invalid signed_request signature");
    let data: unknown;
    try {
      data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      throw new BadRequestException("Malformed signed_request payload");
    }
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new BadRequestException("Malformed payload");
    const value = data as Record<string, unknown>;
    if (value.algorithm !== "HMAC-SHA256") throw new BadRequestException("Unsupported algorithm");
    if (typeof value.user_id !== "string" || !/^[0-9]{1,128}$/.test(value.user_id))
      throw new BadRequestException("Invalid user_id");
    return value.user_id;
  }
  async requestDeletion(
    input: string,
    requestType: MetaRequestType = "DELETION",
  ): Promise<{ confirmation_code: string; url: string }> {
    const subject = this.parseSignedRequest(input);
    // Stable encryption key, domain separated; no raw identity or guessed asset association.
    const subjectDigest = crypto
      .createHmac("sha256", this.config.get("ENCRYPTION_KEY", { infer: true }))
      .update("meta-data-request:v1:")
      .update(subject)
      .digest("hex");
    const requestDigest = crypto
      .createHmac("sha256", this.config.get("ENCRYPTION_KEY", { infer: true }))
      .update("meta-data-request-payload:v1:")
      .update(input)
      .digest("hex");
    const row = await this.prisma.metaDataRequest.upsert({
      where: { requestDigest_requestType: { requestDigest, requestType } },
      create: {
        subjectDigest,
        requestDigest,
        requestType,
        confirmationCode: crypto.randomBytes(32).toString("hex"),
      },
      update: {},
    });
    return {
      confirmation_code: row.confirmationCode,
      url: `${this.config.get("FRONTEND_URL", { infer: true })}/data-deletion-status/${row.confirmationCode}`,
    };
  }
  async checkDeletionStatus(confirmationCode: string) {
    if (!/^[a-f0-9]{64}$/.test(confirmationCode)) return { status: "NOT_FOUND" as const };
    const row = await this.prisma.metaDataRequest.findUnique({ where: { confirmationCode } });
    if (!row) return { status: "NOT_FOUND" as const };
    return {
      status: row.status as "MANUAL_REVIEW" | "COMPLETED",
      requestType: row.requestType as MetaRequestType,
      requestedAt: row.requestedAt.toISOString(),
      ...(row.completedAt ? { completedAt: row.completedAt.toISOString() } : {}),
      supportEmail: "customercare@agentic-employee.org",
      message:
        row.status === "COMPLETED"
          ? "The verified request has been fulfilled within its confirmed scope. Contact support for lawful retention details."
          : "Received for manual review. We cannot safely associate this Facebook identity with a business automatically. Contact support with this code; proof of account control is required. Removing authorization and deleting account data are separate requests.",
    };
  }
}
