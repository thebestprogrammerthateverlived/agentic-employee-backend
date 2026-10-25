import { Logger } from '@nestjs/common';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import { EmailService } from '../../../common/services/email.service';
import { PrismaService } from '../../../common/services/prisma.service';
import { RedisService } from '../../../common/services/redis.service';
import { NotificationsService } from '../../../notifications/notifications.service';
import { NotificationType } from '../../../notifications/dto/notification-type.enum';
import type { ConversationTurn } from '../support-agent.service';

export const SUPPORT_OPERATOR_EMAIL = 'customercare@agentic-employee.org';
const MAX_ESCALATIONS_PER_DAY = 3;

const logger = new Logger('SupportEscalationTool');

export interface EscalationDeps {
  prisma: PrismaService;
  redis: RedisService;
  email: EmailService;
  // Optional — when present we ALSO route a SUPPORT_ESCALATION notification to
  // the owner so they can see in their dashboard that their request was
  // logged. The platform-support email below always still goes out (it's the
  // operator's inbox).
  notifications?: NotificationsService;
  frontendUrl: string;
}

export interface EscalationContext {
  businessId: string;
  recentTurns: readonly ConversationTurn[];
}

export async function escalateToSupport(
  deps: EscalationDeps,
  ctx: EscalationContext,
  reason: string,
): Promise<{ escalated: boolean; reason?: string }> {
  const today = new Date().toISOString().slice(0, 10);
  const dedupKey = `support:escalation:${ctx.businessId}:${today}:count`;
  // INCR + EXPIRE NX is atomic enough for our cap (3/day per business).
  const count = await deps.redis.incr(dedupKey);
  if (count === 1) {
    await deps.redis.expire(dedupKey, 60 * 60 * 24);
  }
  if (count > MAX_ESCALATIONS_PER_DAY) {
    logger.warn(
      `Escalation cap hit for business=${ctx.businessId} (${count}/${MAX_ESCALATIONS_PER_DAY} today) — not emailing`,
    );
    return {
      escalated: false,
      reason: 'cap-exceeded',
    };
  }

  const biz = await deps.prisma.business.findUnique({
    where: { id: ctx.businessId },
    select: {
      businessName: true,
      ownerName: true,
      ownerEmail: true,
      ownerPhone: true,
    },
  });
  if (!biz) {
    logger.error(`escalation requested for unknown business ${ctx.businessId}`);
    return { escalated: false, reason: 'unknown-business' };
  }

  const transcript = ctx.recentTurns
    .slice(-10)
    .map((t) => `[${t.role.toUpperCase()}] ${redact(t.content)}`)
    .join('\n');

  const dashboardLink = `${deps.frontendUrl}/conversations`;
  const subject = `[support] ${biz.businessName} — ${reason.slice(0, 80)}`;
  const body = [
    `An AgentEmployee owner asked for human support.`,
    ``,
    `Reason: ${reason}`,
    ``,
    `OWNER`,
    `  Name:    ${biz.ownerName}`,
    `  Email:   ${biz.ownerEmail}`,
    `  Phone:   ${biz.ownerPhone}`,
    `  Business: ${biz.businessName} (id: ${ctx.businessId})`,
    ``,
    `RECENT CONVERSATION (last 10 turns, customer PII redacted)`,
    transcript || '(no prior turns)',
    ``,
    `Dashboard: ${dashboardLink}`,
    ``,
    `-- AgentEmployee support escalation bot`,
  ].join('\n');

  try {
    await deps.email.sendMail({
      to: SUPPORT_OPERATOR_EMAIL,
      subject,
      text: body,
    });
    logger.log(
      `Escalated business=${ctx.businessId} reason="${reason.slice(0, 60)}"`,
    );

    // Best-effort owner-side audit/notification — never blocks the operator email.
    if (deps.notifications) {
      try {
        await deps.notifications.send(
          ctx.businessId,
          NotificationType.SUPPORT_ESCALATION,
          null,
          {
            reason,
            ownerName: biz.ownerName,
            ownerEmail: biz.ownerEmail,
            ownerPhone: biz.ownerPhone,
            businessName: biz.businessName,
            transcriptExcerpt: transcript,
            dashboardUrl: dashboardLink,
          },
        );
      } catch (innerErr) {
        logger.warn(
          `Owner-side SUPPORT_ESCALATION notification failed (operator email still sent): ${(innerErr as Error).message}`,
        );
      }
    }

    return { escalated: true };
  } catch (err) {
    logger.error(
      `Failed to email escalation for business=${ctx.businessId}: ${(err as Error).message}`,
    );
    return { escalated: false, reason: 'email-failed' };
  }
}

/**
 * LangChain tool wrapper around escalateToSupport so the LLM can call it
 * itself when it judges it can't resolve a question. The fullConversationContext
 * arg is accepted for trace clarity but we always rebuild the transcript from
 * the deps to avoid the LLM injecting a forged transcript.
 */
export function createEscalateToSupportTool(
  deps: EscalationDeps,
  ctx: EscalationContext,
) {
  return tool(
    async ({ reason }) => {
      const result = await escalateToSupport(deps, ctx, reason);
      if (result.escalated) {
        return JSON.stringify({
          escalated: true,
          message:
            "I've passed this to our support team — they'll reach out within 24 hours.",
        });
      }
      if (result.reason === 'cap-exceeded') {
        return JSON.stringify({
          escalated: false,
          message:
            'You have already opened the maximum number of support escalations for today (3). Our team is on the previous ones — please email customercare@agentic-employee.org if it is urgent.',
        });
      }
      return JSON.stringify({
        escalated: false,
        message:
          "I couldn't reach our support team automatically. Please email customercare@agentic-employee.org directly.",
      });
    },
    {
      name: 'escalate_to_support',
      description:
        "Escalate the owner's question to a human on the AgentEmployee support team. Use ONLY when the question requires action only a human can take (a refund, a manual investigation, a billing dispute, an account-level change), or when the owner explicitly asks for a human. Do not escalate for questions you can answer from the FAQ or by inspecting account state with your other tools. Returns a confirmation message you should pass on to the owner verbatim.",
      schema: z.object({
        reason: z
          .string()
          .min(4)
          .max(200)
          .describe(
            "A one-sentence reason for the escalation, used as the email subject (e.g. 'refund request for order XYZ', 'WhatsApp number stuck unverified', 'owner asked for a human').",
          ),
      }),
    },
  );
}

/** Clear requests for a person, rather than mentions of the platform's AI agent. */
export function isExplicitHumanRequest(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/^please[\s,]+/, '');
  return (
    /^\/?(?:human(?: support)?|person|operator)(?: please)?[.!?]*$/.test(t) ||
    /^(?:(?:(?:can|could|may) i|let me|i (?:want|need|would like) to)\s+)?(?:talk|speak|chat)\s+(?:to|with)\s+(?:(?:a|an|the)\s+)?(?:human|real person|person|operator|support team|someone)\b/.test(t) ||
    /^(?:i (?:want|need|would like|prefer)|connect me (?:to|with)|put me (?:through to|in touch with)|escalate(?: this)? to)\s+(?:(?:a|an|the)\s+)?(?:human|real person|person|operator|support team)\b/.test(t)
  );
}

/** A negative answer only means escalation after the support agent offered it. */
export function isHumanRequestReply(text: string): boolean {
  const t = text.trim().toLowerCase();
  return /^(?:no(?: thanks| thank you)?|n)[.!?]*$/.test(t) || isExplicitHumanRequest(text);
}

/**
 * Strip obvious customer PII from a conversation snippet before emailing.
 * The owner's own info is fine; we just don't want to dump customer names
 * or full phone numbers into the operator's inbox.
 */
function redact(content: string): string {
  return (
    content
      // International phone numbers (rough): + then 8+ digits, or 10-15 digit runs
      .replace(/\+?\d[\d\s\-()]{7,}\d/g, '[phone redacted]')
      // E-mail addresses
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email redacted]')
      // Card-like 13-19 digit runs
      .replace(/\b\d{13,19}\b/g, '[card redacted]')
  );
}
