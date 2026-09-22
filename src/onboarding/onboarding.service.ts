import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { compare, hash } from 'bcryptjs';
import { randomInt } from 'node:crypto';

import { EmailService } from '../common/services/email.service';
import { OnboardingStateMachineService } from '../common/services/onboarding-state-machine.service';
import { PrismaService } from '../common/services/prisma.service';

const CODE_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const CODE_COOLDOWN_MS = 2 * 60 * 1000; // 2 minutes between sends
const BCRYPT_COST = 10;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
    private readonly stateMachine: OnboardingStateMachineService,
  ) {}

  async startVerification(businessId: string): Promise<{ sent: true }> {
    const business = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        ownerEmail: true,
        ownerName: true,
        ownerWhatsappVerified: true,
        ownerWaVerifyCodeHash: true,
      },
    });

    if (business.ownerWhatsappVerified) {
      throw new ConflictException('Already verified');
    }

    // Rate limit: reject if code was sent less than 2 minutes ago
    if (business.ownerWaVerifyCodeHash) {
      const parts = business.ownerWaVerifyCodeHash.split('|');
      const sentAt = parseInt(parts[1] ?? '0', 10);
      if (Date.now() - sentAt < CODE_COOLDOWN_MS) {
        throw new BadRequestException('Code already sent, wait 2 minutes');
      }
    }

    const code = randomInt(100000, 999999).toString();
    const codeHash = await hash(code, BCRYPT_COST);
    const ownerNameHtml = escapeHtml(business.ownerName);

    await this.prisma.business.update({
      where: { id: businessId },
      data: { ownerWaVerifyCodeHash: `${codeHash}|${Date.now()}` },
    });

    await this.email.sendMail({
      to: business.ownerEmail,
      subject: 'Your AgentEmployee verification code',
      text:
        `Hi ${business.ownerName} 👋,\n\n` +
        `Your AgentEmployee verification code is: ${code}\n\n` +
        'Enter this code on the verification page to activate your store. ' +
        'It expires in 10 minutes.\n\n' +
        'If you did not request this code, you can ignore this email.',
      html:
        `<p>Hi ${ownerNameHtml},</p>` +
        '<p>Your AgentEmployee verification code is:</p>' +
        `<p style="font-size:24px;font-weight:700;letter-spacing:4px">${code}</p>` +
        '<p>Enter this code on the verification page to activate your store. ' +
        'It expires in 10 minutes.</p>' +
        '<p>If you did not request this code, you can ignore this email.</p>',
    });

    this.logger.log(`Verification code emailed to ${business.ownerEmail} for business ${businessId}`);
    return { sent: true };
  }

  async confirmVerification(businessId: string, code: string): Promise<{ verified: true }> {
    const business = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        ownerWaVerifyCodeHash: true,
        ownerWhatsappVerified: true,
        onboardingStatus: true,
      },
    });

    if (business.ownerWhatsappVerified) {
      throw new ConflictException('Already verified');
    }

    if (!business.ownerWaVerifyCodeHash) {
      throw new BadRequestException('No verification in progress');
    }

    const [codeHash, timestampStr] = business.ownerWaVerifyCodeHash.split('|');
    const sentAt = parseInt(timestampStr ?? '0', 10);

    if (Date.now() - sentAt > CODE_EXPIRY_MS) {
      throw new BadRequestException('Code expired');
    }

    const valid = await compare(code, codeHash!);
    if (!valid) {
      throw new UnauthorizedException('Invalid code');
    }

    const currentStatus = business.onboardingStatus as string;

    if (
      this.stateMachine.isAtLeast(
        currentStatus as 'REGISTERED' | 'WA_VERIFIED' | 'WA_CONNECTED' | 'LIVE',
        'WA_CONNECTED',
      )
    ) {
      // 7.6: mid-way entry — seller already connected WhatsApp (e.g. migration
      // path). Set the boolean without moving the status backward.
      await this.prisma.business.update({
        where: { id: businessId },
        data: { ownerWhatsappVerified: true, ownerWaVerifyCodeHash: null },
      });
      this.logger.log(
        `Business ${businessId} email-verified (mid-way entry at ${currentStatus}); status unchanged`,
      );
    } else {
      await this.stateMachine.transition(businessId, 'WA_VERIFIED');
      await this.prisma.business.update({
        where: { id: businessId },
        data: { ownerWhatsappVerified: true, ownerWaVerifyCodeHash: null },
      });
      this.logger.log(
        `Business ${businessId} email-verified (identity); awaiting WhatsApp connect`,
      );
    }

    return { verified: true };
  }
}
