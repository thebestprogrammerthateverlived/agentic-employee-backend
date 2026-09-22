import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { RedisService } from '../common/services/redis.service';
import { MetaGraphService } from './meta-graph.service';
import { WhatsappCredentialResolver } from './whatsapp-credential-resolver.service';
import {
  CUSTOMER_COMMANDS,
  CUSTOMER_ICE_BREAKERS,
  OWNER_COMMANDS,
  OWNER_ICE_BREAKERS,
} from './slash-commands';

// Bump when the command sets change so every number re-syncs on next boot.
const COMMANDS_VERSION = 'v1';
// Re-push at most monthly per number (keeps Meta in sync without spamming Graph).
const DONE_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Pushes native slash commands + ice breakers to WhatsApp numbers via the
 * conversational_automation endpoint. Runs once on boot for the control number
 * and every connected tenant (Redis-guarded so it only calls Meta once per
 * number per COMMANDS_VERSION). Also exposes configureTenant() for the
 * embedded-signup connect flow to call for a brand-new tenant.
 *
 * Everything here is best-effort: a Meta failure is logged and never blocks boot.
 */
@Injectable()
export class ConversationalComponentsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConversationalComponentsService.name);

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    private readonly credResolver: WhatsappCredentialResolver,
    private readonly redis: RedisService,
    private readonly metaGraph: MetaGraphService,
  ) {}

  onApplicationBootstrap(): void {
    void this.bootstrap().catch((err) =>
      this.logger.warn(`conversational-components bootstrap failed: ${err.message}`),
    );
  }

  private async bootstrap(): Promise<void> {
    await this.configureControlNumber();
    await this.configureAllTenants();
  }

  /** Owner-facing commands on the platform control number. */
  async configureControlNumber(): Promise<void> {
    const phoneNumberId = this.config.get('PLATFORM_CONTROL_PHONE_NUMBER_ID', {
      infer: true,
    });
    const token = this.config.get('PLATFORM_CONTROL_TOKEN', { infer: true });
    if (!phoneNumberId || !token) return;
    if (await this.alreadyDone(phoneNumberId)) return;
    try {
      await this.metaGraph.setConversationalComponents(phoneNumberId, token, {
        commands: OWNER_COMMANDS,
        prompts: OWNER_ICE_BREAKERS,
        enableWelcomeMessage: false,
      });
      await this.markDone(phoneNumberId);
      this.logger.log('[conv-components] configured control number commands');
    } catch (err) {
      this.logger.warn(
        `[conv-components] control number config failed: ${(err as Error).message}`,
      );
    }
  }

  /** Customer-facing commands on every connected tenant number. */
  async configureAllTenants(): Promise<void> {
    const ids = await this.credResolver.listConnectedBusinessIds();
    for (const id of ids) {
      await this.configureTenant(id).catch((err) => {
        const msg = (err as Error).message;
        if (/access token|oauth|\b190\b/i.test(msg)) {
          this.logger.debug(
            `[conv-components] tenant ${id} skipped (no valid WhatsApp token)`,
          );
        } else {
          this.logger.warn(
            `[conv-components] tenant ${id} config failed: ${msg}`,
          );
        }
      });
    }
  }

  /** Configure one tenant's customer-facing commands (call on connect too). */
  async configureTenant(businessId: string): Promise<void> {
    const creds = await this.credResolver.getCredentialsForBusiness(businessId);
    if (!creds) return;
    if (await this.alreadyDone(creds.phoneNumberId)) return;
    await this.metaGraph.setConversationalComponents(creds.phoneNumberId, creds.token, {
      commands: CUSTOMER_COMMANDS,
      prompts: CUSTOMER_ICE_BREAKERS,
      enableWelcomeMessage: false,
    });
    await this.markDone(creds.phoneNumberId);
    this.logger.log(`[conv-components] configured tenant ${businessId} commands`);
  }

  private doneKey(phoneNumberId: string): string {
    return `wa:cc:done:${phoneNumberId}:${COMMANDS_VERSION}`;
  }

  private async alreadyDone(phoneNumberId: string): Promise<boolean> {
    return (await this.redis.get(this.doneKey(phoneNumberId))) !== null;
  }

  private async markDone(phoneNumberId: string): Promise<void> {
    await this.redis.set(this.doneKey(phoneNumberId), '1', 'EX', DONE_TTL_SECONDS);
  }
}
