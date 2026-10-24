import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrismaService } from '../common/services/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { EmbeddedSignupExchangeDto } from './dto/embedded-signup-exchange.dto';
import { OnboardingStepDto } from './dto/onboarding-step.dto';
import { OnboardingService } from './onboarding.service';

/**
 * Embedded Signup controller — thin HTTP layer over OnboardingService.
 *
 * Endpoints:
 *   POST /exchange — start or complete the Embedded Signup code exchange
 *   POST /resume  — resume an incomplete onboarding (token already saved)
 *   POST /step    — fire-and-forget session logging (SUBMIT/PROGRESS/CANCEL/ERROR)
 *   GET  /status  — check for an incomplete attempt that can be resumed
 */
@Controller('whatsapp/embedded-signup')
@UseGuards(JwtAuthGuard)
export class EmbeddedSignupController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly onboarding: OnboardingService,
  ) {}

  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  async exchange(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: EmbeddedSignupExchangeDto,
  ): Promise<{
    success: true;
    phoneNumber: string | null;
    displayName: string | null;
    qualityRating: string | null;
    attemptId: string;
    resumed: boolean;
  }> {
    return this.onboarding.exchange(businessId, dto);
  }

  /**
   * POST /whatsapp/embedded-signup/resume
   *
   * Resume an incomplete onboarding. The seller does NOT need to re-run
   * Embedded Signup — the token was saved on the first exchange. Only the
   * steps that haven't completed yet are replayed.
   */
  @Post('resume')
  @HttpCode(HttpStatus.OK)
  async resume(
    @CurrentUser('businessId') businessId: string,
  ): Promise<{
    success: true;
    phoneNumber: string | null;
    displayName: string | null;
    qualityRating: string | null;
    attemptId: string;
    resumed: boolean;
  }> {
    return this.onboarding.resume(businessId);
  }

  /**
   * GET /whatsapp/embedded-signup/status
   *
   * Check whether this business has an incomplete onboarding attempt that
   * can be resumed. The dashboard uses this to show a "Finish setup" button.
   */
  @Get('status')
  async getOnboardingStatus(
    @CurrentUser('businessId') businessId: string,
  ): Promise<{
    hasIncomplete: boolean;
    attempt: {
      id: string;
      createdAt: Date;
      currentStep: string | null;
      lastError: string | null;
      esCompletedAt: Date | null;
      stepsCompleted: string[];
    } | null;
  }> {
    const attempt = await this.onboarding.getIncompleteAttempt(businessId);
    if (!attempt) {
      return { hasIncomplete: false, attempt: null };
    }
    const exchangeSteps = (attempt.exchangeSteps ?? {}) as Record<
      string,
      { status?: string }
    >;
    const stepsCompleted = Object.entries(exchangeSteps)
      .filter(([, v]) => v?.status === 'done')
      .map(([k]) => k);

    return {
      hasIncomplete: true,
      attempt: {
        id: attempt.id,
        createdAt: attempt.createdAt,
        currentStep: attempt.currentStep,
        lastError: attempt.lastError,
        esCompletedAt: attempt.esCompletedAt,
        stepsCompleted,
      },
    };
  }

  /**
   * POST /whatsapp/embedded-signup/step
   *
   * Fire-and-forget session logging. The frontend posts SUBMIT, PROGRESS,
   * CANCEL and ERROR events as the seller walks through the Embedded Signup
   * screens. We append each event to the current OnboardingAttempt so we can
   * see where sellers drop out.
   */
  @Post('step')
  @HttpCode(HttpStatus.NO_CONTENT)
  async recordStep(
    @CurrentUser('businessId') businessId: string,
    @Body() dto: OnboardingStepDto,
  ): Promise<void> {
    if (dto.attemptId || dto.clientSessionId || dto.sessionData) {
      await this.onboarding.recordFacebookCompletion(businessId, dto);
      return;
    }
    const stepEntry = {
      event: dto.event!,
      currentStep: dto.currentStep,
      timestamp: new Date().toISOString(),
      ...(dto.errorMessage ? { errorMessage: dto.errorMessage } : {}),
    };

    let attempt = await this.prisma.onboardingAttempt.findFirst({
      // Popup progress belongs to a token-free session. A cancelled new popup
      // must not close a saved authorization which the seller can still resume.
      where: { businessId, completedAt: null, tokenEnc: null, esVersion: 'v4' },
      orderBy: { createdAt: 'desc' },
      select: { id: true, steps: true },
    });

    if (!attempt) {
      await this.prisma.onboardingAttempt.create({
        data: {
          businessId,
          esVersion: 'v4',
          steps: [stepEntry],
          currentStep: dto.currentStep,
          ...(dto.event === 'ERROR' || dto.event === 'CANCEL'
            ? { lastError: dto.errorMessage ?? dto.event, completedAt: new Date() }
            : {}),
        },
      });
      return;
    }

    const existingSteps = Array.isArray(attempt.steps) ? attempt.steps : [];
    const updatedSteps = [
      ...(existingSteps as Prisma.JsonArray),
      stepEntry as unknown as Prisma.InputJsonValue,
    ] as Prisma.InputJsonValue;

    const isTerminal = dto.event === 'CANCEL' || dto.event === 'ERROR';
    await this.prisma.onboardingAttempt.update({
      where: { id: attempt.id },
      data: {
        steps: updatedSteps,
        currentStep: dto.currentStep,
        ...(isTerminal
          ? { lastError: dto.errorMessage ?? dto.event, completedAt: new Date() }
          : {}),
      },
    });
  }
}
