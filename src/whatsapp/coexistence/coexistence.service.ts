import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';

import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { MetaGraphService } from '../meta-graph.service';
import { WhatsappCredentialResolver } from '../whatsapp-credential-resolver.service';
import { toE164 } from '../phone.util';
import { CoexistenceSyncQueue } from './coexistence-sync.queue';

const SYNC_DEADLINE_MS = 24 * 60 * 60 * 1000;
const WARNING_THRESHOLD_MS = 60 * 60 * 1000;
const REDIS_GUARD_TTL_S = 25 * 60 * 60; // 25h — slightly past the 24h deadline

// Error code for "user declined history sharing" — normal, not a failure.
const HISTORY_DECLINED_CODE = 2593109;

@Injectable()
export class CoexistenceService {
  private readonly logger = new Logger(CoexistenceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly meta: MetaGraphService,
    private readonly credResolver: WhatsappCredentialResolver,
    private readonly syncQueue: CoexistenceSyncQueue,
  ) {}

  // ---------------------------------------------------------------------------
  // 2.3 — Init sync: called right after a coexistence onboarding completes
  // ---------------------------------------------------------------------------

  async initSync(businessId: string, phoneNumberId: string, onboardingCompletedAt?: Date): Promise<void> {
    const remaining = onboardingCompletedAt
      ? SYNC_DEADLINE_MS - (Date.now() - onboardingCompletedAt.getTime())
      : SYNC_DEADLINE_MS;
    if (remaining <= 0) return;
    const sync = await this.prisma.coexistenceSync.create({
      data: { businessId, phoneNumberId, ...(onboardingCompletedAt ? { createdAt: onboardingCompletedAt } : {}) },
    });

    await this.syncQueue.enqueue({
      type: 'fire_sync',
      syncId: sync.id,
    });

    // Warning job at 1 hour
    await this.syncQueue.enqueueDelayed(
      { type: 'deadline_check', syncId: sync.id },
      Math.max(0, remaining - (SYNC_DEADLINE_MS - WARNING_THRESHOLD_MS)),
    );

    // Hard deadline at 24 hours
    await this.syncQueue.enqueueDelayed(
      { type: 'deadline_check', syncId: sync.id },
      remaining,
    );

    this.logger.log(
      `Coexistence sync initiated: sync=${sync.id} business=${businessId} phone=${phoneNumberId}`,
    );
  }

  // ---------------------------------------------------------------------------
  // 2.2 + 2.3 — Fire the actual smb_app_data calls (contacts first, then history)
  // ---------------------------------------------------------------------------

  async fireSync(syncId: string): Promise<void> {
    const sync = await this.prisma.coexistenceSync.findUnique({
      where: { id: syncId },
    });
    if (!sync) throw new NotFoundException(`CoexistenceSync ${syncId} not found`);
    if (sync.completedAt || sync.failedAt) return;
    if (Date.now() - sync.createdAt.getTime() >= SYNC_DEADLINE_MS) {
      await this.failSync(syncId, 'Sync deadline expired (24 hours from onboarding)');
      return;
    }

    const creds = await this.credResolver.getCredentialsForBusiness(sync.businessId);
    if (!creds) {
      await this.failSync(syncId, 'Business has no WhatsApp token');
      return;
    }

    const accessToken = creds.token;
    const now = new Date();
    const deadline = new Date(sync.createdAt.getTime() + SYNC_DEADLINE_MS);

    // --- Contacts sync (must go first per Meta docs) ---
    if (!sync.contactsSyncFired) {
      const redisKey = `coex:sync:contacts:${sync.phoneNumberId}`;
      const claimed = await this.redis.set(redisKey, '1', 'EX', REDIS_GUARD_TTL_S, 'NX');

      if (claimed === null) {
        this.logger.warn(
          `Contacts sync already claimed for phone=${sync.phoneNumberId} — skipping`,
        );
      } else {
        try {
          const result = await this.meta.triggerSmbSync(
            sync.phoneNumberId,
            'smb_app_state_sync',
            accessToken,
          );
          await this.prisma.coexistenceSync.update({
            where: { id: syncId },
            data: {
              contactsSyncFired: true,
              contactsSyncRequestId: result.requestId ?? null,
              syncStartedAt: now,
              syncDeadlineAt: deadline,
            },
          });
        } catch (err) {
          await this.redis.del(redisKey);
          throw err;
        }
      }
    }

    // --- History sync ---
    if (!sync.historySyncFired) {
      const redisKey = `coex:sync:history:${sync.phoneNumberId}`;
      const claimed = await this.redis.set(redisKey, '1', 'EX', REDIS_GUARD_TTL_S, 'NX');

      if (claimed === null) {
        this.logger.warn(
          `History sync already claimed for phone=${sync.phoneNumberId} — skipping`,
        );
      } else {
        try {
          const result = await this.meta.triggerSmbSync(
            sync.phoneNumberId,
            'history',
            accessToken,
          );
          await this.prisma.coexistenceSync.update({
            where: { id: syncId },
            data: {
              historySyncFired: true,
              historySyncRequestId: result.requestId ?? null,
              ...(sync.syncStartedAt
                ? {}
                : { syncStartedAt: now, syncDeadlineAt: deadline }),
            },
          });
        } catch (err) {
          await this.redis.del(redisKey);
          throw err;
        }
      }
    }

    this.logger.log(`Coexistence sync fired: sync=${syncId}`);
  }

  // ---------------------------------------------------------------------------
  // 2.5 — Handle history webhook chunks (runs on the worker, NOT inline)
  // ---------------------------------------------------------------------------

  async handleHistoryWebhook(
    phoneNumberId: string,
    rawData: unknown,
  ): Promise<void> {
    const sync = await this.findSyncByPhone(phoneNumberId);
    if (!sync) {
      this.logger.warn(`History webhook for unknown phone=${phoneNumberId}`);
      return;
    }

    // rawData can be:
    //   - HistoryEntry[] (history chunks from the webhook controller)
    //   - { mediaMessages: unknown[] } (media assets arriving later)
    //   - { errors: [...] } (error from Meta)
    const entries = Array.isArray(rawData) ? (rawData as HistoryEntry[]) : [];
    const wrapper = !Array.isArray(rawData) ? (rawData as Record<string, unknown>) : null;

    // Handle error 2593109: user declined history sharing
    const errors = (wrapper?.errors ?? []) as Array<{ code: number; title?: string }>;
    if (errors.some((e) => e.code === HISTORY_DECLINED_CODE)) {
      this.logger.log(
        `History sharing declined by seller for sync=${sync.id} — marking done`,
      );
      await this.prisma.coexistenceSync.update({
        where: { id: sync.id },
        data: { historyDeclined: true, historySyncDone: true },
      });
      await this.checkSyncCompletion(sync.id);
      return;
    }

    if (!entries.length) return;

    // Sort chunks by chunk_order before processing
    const sorted = [...entries].sort(
      (a, b) => (a.metadata?.chunk_order ?? 0) - (b.metadata?.chunk_order ?? 0),
    );

    for (const entry of sorted) {
      const phase = entry.metadata?.phase ?? 0;
      const progress = entry.metadata?.progress ?? 0;

      // Process threads → conversations + messages
      for (const thread of entry.threads ?? []) {
        const customerPhone = toE164(thread.id);
        await this.ingestHistoryThread(sync.businessId, customerPhone, phoneNumberId, thread.messages ?? []);
      }

      // Update progress
      const progressField =
        phase === 0
          ? 'historyPhase0Progress'
          : phase === 1
            ? 'historyPhase1Progress'
            : 'historyPhase2Progress';

      const currentSync = await this.prisma.coexistenceSync.findUnique({
        where: { id: sync.id },
        select: { [progressField]: true },
      });

      const currentProgress = (currentSync as Record<string, number>)?.[progressField] ?? 0;
      if (progress > currentProgress) {
        await this.prisma.coexistenceSync.update({
          where: { id: sync.id },
          data: { [progressField]: progress },
        });
      }
    }

    // Check if all phases are done
    const updated = await this.prisma.coexistenceSync.findUnique({
      where: { id: sync.id },
      select: {
        historyPhase0Progress: true,
        historyPhase1Progress: true,
        historyPhase2Progress: true,
        historySyncDone: true,
      },
    });

    if (
      updated &&
      !updated.historySyncDone &&
      updated.historyPhase0Progress >= 100 &&
      updated.historyPhase1Progress >= 100 &&
      updated.historyPhase2Progress >= 100
    ) {
      await this.prisma.coexistenceSync.update({
        where: { id: sync.id },
        data: { historySyncDone: true },
      });
      this.logger.log(`History sync complete for sync=${sync.id}`);
    }

    await this.checkSyncCompletion(sync.id);
  }

  // ---------------------------------------------------------------------------
  // 2.4 — Handle smb_message_echoes (owner sent from phone)
  // ---------------------------------------------------------------------------

  async handleMessageEchoes(
    phoneNumberId: string,
    rawData: unknown,
  ): Promise<void> {
    const resolved = await this.credResolver.findBusinessByPhoneNumberId(phoneNumberId);
    if (!resolved) {
      this.logger.warn(`Message echoes for unknown phone=${phoneNumberId}`);
      return;
    }
    const bizId = resolved.businessId;

    const echoes = Array.isArray(rawData) ? (rawData as MessageEcho[]) : [];
    if (!echoes.length) return;

    for (const echo of echoes) {
      // Skip revoke/edit — log and move on
      if (echo.type === 'revoke' || echo.type === 'edit') {
        this.logger.debug(
          `Skipping ${echo.type} echo id=${echo.id} for business=${bizId}`,
        );
        continue;
      }

      const customerPhone = toE164(echo.to);
      const content = this.extractEchoContent(echo);

      const conversation = await this.prisma.conversation.upsert({
        where: {
          businessId_channel_customerRef_phoneNumberId: {
            businessId: bizId,
            channel: 'WHATSAPP',
            customerRef: customerPhone,
            phoneNumberId,
          },
        },
        create: {
          businessId: bizId,
          channel: 'WHATSAPP',
          customerRef: customerPhone,
          customerPhone,
          phoneNumberId,
        },
        update: {},
        select: { id: true, agentPaused: true },
      });

      // Write the owner's message
      try {
        await this.prisma.message.create({
          data: {
            conversationId: conversation.id,
            role: 'USER',
            senderRole: 'OWNER_MANUAL',
            content,
            whatsappMessageId: echo.id,
            messageType: echo.type,
          },
        });
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          // Idempotent: already persisted
          continue;
        }
        throw err;
      }

      // Pause the agent — owner is handling it on their phone
      if (!conversation.agentPaused) {
        await this.prisma.conversation.update({
          where: { id: conversation.id },
          data: {
            agentPaused: true,
            pausedReason: 'OWNER_REPLIED_ON_DEVICE',
            pausedAt: new Date(),
            pausedSummary: 'Owner replied from the WhatsApp Business App',
          },
        });
        this.logger.log(
          `Agent paused on conversation=${conversation.id} — owner replied from device`,
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2.6 — Handle smb_app_state_sync (contacts from phone)
  // ---------------------------------------------------------------------------

  async handleStateSync(
    phoneNumberId: string,
    rawData: unknown,
  ): Promise<void> {
    const resolved = await this.credResolver.findBusinessByPhoneNumberId(phoneNumberId);
    if (!resolved) {
      this.logger.warn(`State sync for unknown phone=${phoneNumberId}`);
      return;
    }
    const bizId = resolved.businessId;

    const sync = await this.findSyncByPhone(phoneNumberId);

    const entries = Array.isArray(rawData) ? (rawData as StateSyncEntry[]) : [];
    if (!entries.length) return;

    for (const entry of entries) {
      if (entry.type !== 'contact') continue;

      const waPhone = toE164(entry.contact?.phone_number ?? '');
      if (!waPhone) continue;

      if (entry.action === 'add') {
        await this.prisma.businessContact.upsert({
          where: {
            businessId_waPhone: { businessId: bizId, waPhone },
          },
          create: {
            businessId: bizId,
            waPhone,
            fullName: entry.contact?.full_name ?? null,
            firstName: entry.contact?.first_name ?? null,
          },
          update: {
            fullName: entry.contact?.full_name ?? undefined,
            firstName: entry.contact?.first_name ?? undefined,
            removedAt: null,
            syncedAt: new Date(),
          },
        });

        // Enrich any existing conversation with the contact name
        if (entry.contact?.full_name) {
          await this.prisma.conversation.updateMany({
            where: {
              businessId: bizId,
              channel: 'WHATSAPP',
              customerRef: waPhone,
              customerName: null,
            },
            data: { customerName: entry.contact.full_name },
          });
        }
      } else if (entry.action === 'remove') {
        await this.prisma.businessContact.updateMany({
          where: { businessId: bizId, waPhone },
          data: { removedAt: new Date() },
        });
      }
    }

    // Mark contacts sync done if this came during the initial sync
    if (sync && !sync.contactsSyncDone) {
      await this.prisma.coexistenceSync.update({
        where: { id: sync.id },
        data: { contactsSyncDone: true },
      });
      await this.checkSyncCompletion(sync.id);
    }
  }

  // ---------------------------------------------------------------------------
  // 2.3 — Deadline check
  // ---------------------------------------------------------------------------

  async handleDeadlineCheck(syncId: string): Promise<void> {
    const sync = await this.prisma.coexistenceSync.findUnique({
      where: { id: syncId },
    });
    if (!sync || sync.completedAt || sync.failedAt) return;

    const age = Date.now() - sync.createdAt.getTime();

    if (!sync.syncStartedAt && age > WARNING_THRESHOLD_MS) {
      this.logger.warn(
        `Coexistence sync ${syncId} has not started after 1 hour — operator action may be needed`,
      );
    }

    if (age > SYNC_DEADLINE_MS) {
      await this.failSync(syncId, 'Sync deadline expired (24 hours from onboarding)');
    }
  }

  // ---------------------------------------------------------------------------
  // Dashboard helper
  // ---------------------------------------------------------------------------

  async getActiveSyncForBusiness(businessId: string) {
    return this.prisma.coexistenceSync.findFirst({
      where: { businessId, completedAt: null, failedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async findSyncByPhone(phoneNumberId: string) {
    return this.prisma.coexistenceSync.findFirst({
      where: { phoneNumberId, completedAt: null, failedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  private async checkSyncCompletion(syncId: string): Promise<void> {
    const sync = await this.prisma.coexistenceSync.findUnique({
      where: { id: syncId },
      select: { contactsSyncDone: true, historySyncDone: true, completedAt: true },
    });
    if (!sync || sync.completedAt) return;

    if (sync.contactsSyncDone && sync.historySyncDone) {
      await this.prisma.coexistenceSync.update({
        where: { id: syncId },
        data: { completedAt: new Date() },
      });
      this.logger.log(`Coexistence sync fully complete: sync=${syncId}`);
    }
  }

  private async failSync(syncId: string, reason: string): Promise<void> {
    this.logger.error(`Coexistence sync failed: sync=${syncId} reason=${reason}`);
    await this.prisma.coexistenceSync.update({
      where: { id: syncId },
      data: { failedAt: new Date(), failedReason: reason },
    });
  }

  private async ingestHistoryThread(
    businessId: string,
    customerPhone: string,
    phoneNumberId: string,
    messages: HistoryMessage[],
  ): Promise<void> {
    if (!messages.length) return;

    const conversation = await this.prisma.conversation.upsert({
      where: {
        businessId_channel_customerRef_phoneNumberId: {
          businessId,
          channel: 'WHATSAPP',
          customerRef: customerPhone,
          phoneNumberId,
        },
      },
      create: {
        businessId,
        channel: 'WHATSAPP',
        customerRef: customerPhone,
        customerPhone,
        phoneNumberId,
      },
      update: {},
      select: { id: true },
    });

    for (const msg of messages) {
      const isFromBusiness = msg.from !== customerPhone.replace('+', '');
      const content =
        msg.type === 'media_placeholder'
          ? '[media — available if sent within 14 days of onboarding]'
          : this.extractHistoryContent(msg);

      try {
        await this.prisma.message.create({
          data: {
            conversationId: conversation.id,
            role: isFromBusiness ? 'USER' : 'USER',
            senderRole: isFromBusiness ? 'OWNER_MANUAL' : 'CUSTOMER',
            content,
            whatsappMessageId: msg.id,
            messageType: msg.type ?? 'text',
          },
        });
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          continue; // idempotent
        }
        throw err;
      }
    }
  }

  private extractEchoContent(echo: MessageEcho): string {
    if (echo.type === 'text') return echo.text?.body ?? '';
    if (echo.type === 'image') return `[image] ${echo.image?.caption ?? ''}`;
    if (echo.type === 'video') return `[video] ${echo.video?.caption ?? ''}`;
    if (echo.type === 'document') return `[document] ${echo.document?.caption ?? echo.document?.filename ?? ''}`;
    return `[${echo.type}]`;
  }

  private extractHistoryContent(msg: HistoryMessage): string {
    if (msg.type === 'text') return msg.text?.body ?? '';
    if (msg.type === 'image') return `[image] ${msg.image?.caption ?? ''}`;
    if (msg.type === 'video') return `[video] ${msg.video?.caption ?? ''}`;
    if (msg.type === 'document') return `[document]`;
    return `[${msg.type ?? 'unknown'}]`;
  }
}

// ---------------------------------------------------------------------------
// Internal type shapes matching Meta's webhook payloads
// ---------------------------------------------------------------------------

interface HistoryEntry {
  metadata?: {
    phase?: number;
    chunk_order?: number;
    progress?: number;
  };
  threads?: Array<{
    id: string;
    messages?: HistoryMessage[];
  }>;
}

interface HistoryMessage {
  from?: string;
  to?: string;
  id: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  image?: { caption?: string };
  video?: { caption?: string };
  document?: { caption?: string; filename?: string };
  history_context?: { status?: string };
}

interface MessageEcho {
  from: string;
  to: string;
  id: string;
  timestamp?: string;
  type: string;
  text?: { body?: string };
  image?: { caption?: string; id?: string };
  video?: { caption?: string; id?: string };
  document?: { caption?: string; filename?: string; id?: string };
}

interface StateSyncEntry {
  type: string;
  action: 'add' | 'remove';
  contact?: {
    phone_number?: string;
    full_name?: string;
    first_name?: string;
  };
  metadata?: { timestamp?: string };
}
