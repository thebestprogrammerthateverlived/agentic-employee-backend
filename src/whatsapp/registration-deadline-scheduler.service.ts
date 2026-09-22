import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { OnboardingService } from './onboarding.service';

@Injectable()
export class RegistrationDeadlineSchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(RegistrationDeadlineSchedulerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly intervalMs = 24 * 60 * 60 * 1000; // 24h

  constructor(private readonly onboarding: OnboardingService) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
    // Run once on startup after a short delay so the app is fully ready.
    setTimeout(() => void this.tick(), 30_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const overdue = await this.onboarding.getOverdueRegistrations();
      if (!overdue.length) return;

      let expired = 0;
      for (const attempt of overdue) {
        if (attempt.daysElapsed >= 14) {
          await this.onboarding.expireAttempt(attempt.id);
          expired++;
          this.logger.warn(
            `Expired onboarding attempt ${attempt.id} (business=${attempt.businessId}, ${attempt.daysElapsed} days since ES)`,
          );
        } else {
          this.logger.warn(
            `Onboarding attempt ${attempt.id} approaching registration deadline (business=${attempt.businessId}, day ${attempt.daysElapsed}/14)`,
          );
        }
      }

      this.logger.log(
        `Registration deadline check: ${overdue.length} overdue, ${expired} expired`,
      );
    } catch (err) {
      this.logger.error('Registration deadline check failed', err);
    } finally {
      this.running = false;
    }
  }
}
