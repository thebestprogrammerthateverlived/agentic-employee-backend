import { Injectable, NotFoundException } from '@nestjs/common';

import { PrismaService } from '../common/services/prisma.service';

interface ListConversationsOptions {
  page?: number;
  limit?: number;
}

interface GetConversationOptions {
  // If present, return only messages created after the message with this id
  // (lightweight polling for the open thread).
  messagesAfter?: string;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DEFAULT_MESSAGE_PAGE = 200;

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

    // Polling cursor: if provided, restrict to messages strictly after the
    // referenced one. We resolve to a timestamp first because string-cmp on
    // cuids isn't ordering-friendly.
    let createdAtCursor: Date | null = null;
    if (opts.messagesAfter) {
      const cursorMsg = await this.prisma.message.findUnique({
        where: { id: opts.messagesAfter },
        select: { conversationId: true, createdAt: true },
      });
      // Belt + braces: a stale or cross-thread cursor is treated as "give me
      // everything" — better than throwing in the middle of a chat poll.
      if (cursorMsg && cursorMsg.conversationId === conversationId) {
        createdAtCursor = cursorMsg.createdAt;
      }
    }

    const messages = await this.prisma.message.findMany({
      where: {
        conversationId,
        ...(createdAtCursor ? { createdAt: { gt: createdAtCursor } } : {}),
      },
      orderBy: { createdAt: 'asc' },
      ...(createdAtCursor ? {} : { take: DEFAULT_MESSAGE_PAGE }),
    });

    return { ...conversation, messages };
  }
}
