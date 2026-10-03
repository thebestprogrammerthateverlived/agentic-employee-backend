import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';

import { MarketingService, type CreateLeadResult } from './marketing.service';

class CreateLeadDto {
  @IsEmail({}, { message: 'Must be a valid email address' })
  @IsNotEmpty({ message: 'Email is required' })
  email!: string;

  @IsString({ message: 'Business name must be a string' })
  @IsNotEmpty({ message: 'Business name is required' })
  @MaxLength(200, { message: 'Business name must not exceed 200 characters' })
  businessName!: string;
}

/**
 * Marketing lead capture controller (public, no auth).
 *
 * Landing-page popup calls POST /marketing/leads with email + business name, gets
 * back a ref code. Visitor writes it down / copies it and brings it to the
 * platform control number on WhatsApp.
 */
@Controller('marketing')
export class MarketingController {
  private readonly logger = new Logger(MarketingController.name);

  constructor(private readonly marketing: MarketingService) {}

  /**
   * Capture a marketing lead.
   *
   * Rate-limited by IP: max 10 leads per IP per hour. Returns 429 if exceeded.
   */
  @Post('leads')
  @HttpCode(HttpStatus.CREATED)
  async createLead(
    @Body() dto: CreateLeadDto,
    @Ip() ip: string,
  ): Promise<CreateLeadResult> {
    // Rate limit check
    const allowed = await this.marketing.checkRateLimit(ip);
    if (!allowed) {
      this.logger.warn(`[marketing] rate limit exceeded for IP ${ip}`);
      throw new BadRequestException(
        'Too many lead submissions from this IP. Please try again in an hour.',
      );
    }

    try {
      const result = await this.marketing.createLead(dto);
      this.logger.log(`[marketing] created lead from IP ${ip}: ${dto.email} → ${result.refCode}`);
      return result;
    } catch (err) {
      this.logger.error(`[marketing] failed to create lead: ${(err as Error).message}`);
      throw new BadRequestException('Failed to create lead. Please try again.');
    }
  }
}
