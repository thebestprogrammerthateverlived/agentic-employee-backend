import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';

import { PrismaService } from '../common/services/prisma.service';
import { RedisService } from '../common/services/redis.service';

export interface CreateLeadDto {
  email: string;
  businessName: string;
}

export interface CreateLeadResult {
  refCode: string;
}

/**
 * Marketing lead capture service.
 *
 * Generates unguessable 6-char ref codes and stores lead info. Rate-limited by IP
 * to prevent spam (max 10 leads per IP per hour).
 */
@Injectable()
export class MarketingService {
  private readonly logger = new Logger(MarketingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Create a new marketing lead.
   *
   * @param dto - Lead email and business name
   * @returns The generated ref code
   * @throws BadRequestException if validation fails
   */
  async createLead(dto: CreateLeadDto): Promise<CreateLeadResult> {
    // Generate a unique 6-character uppercase hex ref code
    const refCode = this.generateRefCode();

    try {
      await this.prisma.marketingLead.create({
        data: {
          email: dto.email.trim(),
          businessName: dto.businessName.trim(),
          refCode,
        },
      });

      this.logger.log(`Created marketing lead: ${dto.email} (${refCode})`);

      return { refCode };
    } catch (err) {
      // If the refCode collision happens (extremely unlikely with 6 hex chars = 16M
      // possibilities), retry once with a new code
      if ((err as any).code === 'P2002' && (err as any).meta?.target?.includes('refCode')) {
        this.logger.warn(`RefCode collision on ${refCode}, retrying`);
        const retryCode = this.generateRefCode();
        await this.prisma.marketingLead.create({
          data: {
            email: dto.email.trim(),
            businessName: dto.businessName.trim(),
            refCode: retryCode,
          },
        });
        this.logger.log(`Created marketing lead (retry): ${dto.email} (${retryCode})`);
        return { refCode: retryCode };
      }
      throw err;
    }
  }

  /**
   * Check IP-based rate limit: max 10 leads per IP per hour.
   *
   * @param ip - Request IP address
   * @returns True if allowed, false if rate limit exceeded
   */
  async checkRateLimit(ip: string): Promise<boolean> {
    const hour = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
    const key = `lead_limit:${ip}:${hour}`;
    const count = await this.redis.incr(key);

    if (count === 1) {
      // First hit in this hour — set TTL
      await this.redis.expire(key, 3600);
    }

    if (count > 10) {
      this.logger.warn(`Rate limit exceeded for IP ${ip}: ${count} leads this hour`);
      return false;
    }

    return true;
  }

  /**
   * Look up a marketing lead by ref code.
   */
  async findLeadByRefCode(refCode: string) {
    return this.prisma.marketingLead.findUnique({
      where: { refCode: refCode.toUpperCase() },
    });
  }

  /**
   * Mark a lead as having been contacted (first message received).
   */
  async markFirstContacted(refCode: string): Promise<void> {
    await this.prisma.marketingLead.update({
      where: { refCode: refCode.toUpperCase() },
      data: { firstContactedAt: new Date() },
    });
    this.logger.log(`Marked first contact for lead ${refCode}`);
  }

  /**
   * Update the "how heard about us" answer for a lead.
   */
  async updateHowHeard(refCode: string, howHeard: string): Promise<void> {
    await this.prisma.marketingLead.update({
      where: { refCode: refCode.toUpperCase() },
      data: { howHeardAboutUs: howHeard },
    });
    this.logger.log(`Updated howHeardAboutUs for lead ${refCode}`);
  }

  private generateRefCode(): string {
    // 3 bytes = 6 hex chars (A-F0-9), unguessable, not sequential
    return randomBytes(3).toString('hex').toUpperCase();
  }
}
