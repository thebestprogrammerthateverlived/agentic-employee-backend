import { ConflictException, Injectable, Logger } from '@nestjs/common';

import { PrismaService } from './prisma.service';

type Status = 'REGISTERED' | 'WA_VERIFIED' | 'WA_CONNECTED' | 'LIVE';
type Path = 'NEW' | 'COEXISTENCE' | 'MIGRATION';

const STATUS_ORDER: Status[] = ['REGISTERED', 'WA_VERIFIED', 'WA_CONNECTED', 'LIVE'];

const FORWARD_TRANSITIONS: Record<Status, Status[]> = {
  REGISTERED: ['WA_VERIFIED', 'WA_CONNECTED'],
  WA_VERIFIED: ['WA_CONNECTED'],
  WA_CONNECTED: ['LIVE'],
  LIVE: [],
};

@Injectable()
export class OnboardingStateMachineService {
  private readonly logger = new Logger(OnboardingStateMachineService.name);

  constructor(private readonly prisma: PrismaService) {}

  canTransitionTo(current: Status, target: Status, path: Path): boolean {
    const allowed = FORWARD_TRANSITIONS[current];
    if (!allowed?.includes(target)) return false;

    if (current === 'REGISTERED' && target === 'WA_CONNECTED') {
      return path === 'MIGRATION';
    }

    return true;
  }

  isAtLeast(current: Status, minimum: Status): boolean {
    return STATUS_ORDER.indexOf(current) >= STATUS_ORDER.indexOf(minimum);
  }

  async transition(businessId: string, target: Status): Promise<void> {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: {
        onboardingStatus: true,
        onboardingPath: true,
        ownerWhatsappVerified: true,
      },
    });

    const current = biz.onboardingStatus as Status;
    const path = (biz.onboardingPath ?? 'NEW') as Path;

    if (current === target) return;

    if (!this.canTransitionTo(current, target, path)) {
      throw new ConflictException(
        `Illegal onboarding transition: ${current} → ${target} (path=${path}, business=${businessId})`,
      );
    }

    await this.prisma.business.update({
      where: { id: businessId },
      data: { onboardingStatus: target },
    });

    this.logger.log(
      `Onboarding transition: ${current} → ${target} (path=${path}, business=${businessId})`,
    );
  }

  async transitionOnDisconnect(businessId: string): Promise<Status> {
    const biz = await this.prisma.business.findUniqueOrThrow({
      where: { id: businessId },
      select: { onboardingStatus: true, ownerWhatsappVerified: true },
    });

    const current = biz.onboardingStatus as Status;
    if (current !== 'WA_CONNECTED' && current !== 'LIVE') {
      return current;
    }

    const target: Status = biz.ownerWhatsappVerified
      ? 'WA_VERIFIED'
      : 'REGISTERED';

    this.logger.log(
      `Onboarding disconnect reset: ${current} → ${target} (emailVerified=${biz.ownerWhatsappVerified}, business=${businessId})`,
    );

    return target;
  }
}
