import { Injectable, NotFoundException } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';

interface ListConversationsOptions {
  page?: number;
  limit?: number;
}

interface GetConversationOptions {
  // If present, return only messages created after the message with this id
  // (lightweight polling for the open thread — always ascending, no window cap).
  messagesAfter?: string;
  // If present, return the page of messages created immediately BEFORE this
  // message id (infinite scroll up). Ignored when `messagesAfter` is set.
  messagesBefore?: string;
  // Page size for the newest-window / older-page loads (default 30, max 100).
  limit?: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
// Message window sizes. The thread view loads the newest slice first (fast
// render) and pages older messages in on scroll-up, rather than shipping the
// whole transcript.
const DEFAULT_MESSAGE_LIMIT = 30;
const MAX_MESSAGE_LIMIT = 100;

/**
 * Dashboard-facing read model for conversations + their messages. Writes (new
 * inbound + outbound messages) flow through the agent + WhatsApp gateway; this
 * service only LISTS and HYDRATES for the seller's UI, always scoped by
 * `businessId` for row-level tenant isolation.
 */
@Injectable()
export class ConversationsService {
  constructor(private readonly prisma: PrismaService) {}

  async listConversations(businessId: string, opts: ListConversationsOptions) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(MAX_LIMIT, Math.max(1, opts.limit ?? DEFAULT_LIMIT));

    const where = { businessId } as const;

    const [rows, total] = await Promise.all([
      this.prisma.conversation.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          _count: { select: { messages: true } },
          // Snip the latest message so the list row can show a preview.
          messages: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: {
              id: true,
              role: true,
              content: true,
              createdAt: true,
            },
          },
        },
      }),
      this.prisma.conversation.count({ where }),
    ]);

    // Flatten the 1-element `messages` array into a `lastMessage` field so the
    // frontend doesn't need to know about the "take: 1" trick.
    const items = rows.map((c) => {
      const { messages, ...rest } = c;
      return { ...rest, lastMessage: messages[0] ?? null };
    });

    return { items, total, page, limit };
  }

  async getConversation(
    businessId: string,
    conversationId: string,
    opts: GetConversationOptions = {},
  ) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        _count: { select: { messages: true } },
      },
    });
    // Defence-in-depth on row-level isolation: collapse a tenant mismatch into
    // a clean 404 so we never leak the existence of another tenant's id.
    if (!conversation || conversation.businessId !== businessId) {
      throw new NotFoundException('Conversation not found');
    }

    const limit = Math.min(
      MAX_MESSAGE_LIMIT,
      Math.max(1, opts.limit ?? DEFAULT_MESSAGE_LIMIT),
    );

    // --- Newer-message polling (append new turns to an open thread) ---
    // We resolve cursor ids to a timestamp because cuid string-cmp isn't
    // ordering-friendly. A stale/cross-thread cursor is treated as absent.
    if (opts.messagesAfter) {
      const afterCursor = await this.resolveCursor(
        opts.messagesAfter,
        conversationId,
      );
      const messages = await this.prisma.message.findMany({
        where: {
          conversationId,
          ...(afterCursor ? { createdAt: { gt: afterCursor } } : {}),
        },
        orderBy: { createdAt: 'asc' },
      });
      return { ...conversation, messages, hasMoreOlder: false };
    }

    // --- Windowed load: newest slice by default, older page on scroll-up ---
    // Fetch `limit + 1` newest-first so we can tell the client whether more
    // older messages exist, then flip to ascending for display.
    const beforeCursor = opts.messagesBefore
      ? await this.resolveCursor(opts.messagesBefore, conversationId)
      : null;

    const windowDesc = await this.prisma.message.findMany({
      where: {
        conversationId,
        ...(beforeCursor ? { createdAt: { lt: beforeCursor } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
    });

    const hasMoreOlder = windowDesc.length > limit;
    const messages = windowDesc.slice(0, limit).reverse(); // oldest → newest

    return { ...conversation, messages, hasMoreOlder };
  }

  /** Resolve a message-id cursor to its createdAt, but only if it belongs to
   *  this conversation (defence against stale / cross-thread cursors). */
  private async resolveCursor(
    messageId: string,
    conversationId: string,
  ): Promise<Date | null> {
    const cursorMsg = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { conversationId: true, createdAt: true },
    });
    return cursorMsg && cursorMsg.conversationId === conversationId
      ? cursorMsg.createdAt
      : null;
  }
}
