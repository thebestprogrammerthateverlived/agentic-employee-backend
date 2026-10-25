import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { ConversationsService } from './conversations.service';
import { GetConversationDto } from './dto/get-conversation.dto';
import { ListConversationsDto } from './dto/list-conversations.dto';
import { OwnerReplyDto } from './dto/owner-reply.dto';
import { TakeoverService } from './takeover.service';
import { WhatsappRecipientPolicyService } from '../whatsapp/whatsapp-recipient-policy.service';
import { WhatsappCredentialResolver } from '../whatsapp/whatsapp-credential-resolver.service';

@Controller('conversations')
@UseGuards(JwtAuthGuard)
export class ConversationsController {
  constructor(
    private readonly conversations: ConversationsService,
    private readonly takeover: TakeoverService,
    private readonly recipientPolicy: WhatsappRecipientPolicyService,
    private readonly credentials: WhatsappCredentialResolver,
  ) {}

  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() dto: ListConversationsDto,
  ) {
    return this.conversations.listConversations(user.businessId, {
      page: dto.page,
      limit: dto.limit,
    });
  }

  @Get(':id')
  getOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Query() dto: GetConversationDto,
  ) {
    return this.conversations.getConversation(user.businessId, id, {
      messagesAfter: dto.messagesAfter,
      messagesBefore: dto.messagesBefore,
      limit: dto.limit,
    });
  }

  /** Owner sends a manual WhatsApp reply on this conversation. */
  @Post(':id/owner-reply')
  @HttpCode(HttpStatus.OK)
  async ownerReply(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: OwnerReplyDto,
  ): Promise<{ ok: true }> {
    // Defence-in-depth row-isolation: re-fetch via the read service so a
    // cross-tenant id throws 404 cleanly before the takeover side-effects run.
    await this.conversations.getConversation(user.businessId, id);
    await this.takeover.ownerManualReply(id, dto.body, user.businessId);
    return { ok: true };
  }

  /** Resume the agent on this conversation (clears paused state). */
  @Post(':id/resume')
  @HttpCode(HttpStatus.OK)
  async resume(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<{ ok: true }> {
    await this.conversations.getConversation(user.businessId, id);
    await this.takeover.resumeConversation(id);
    return { ok: true };
  }

  /** Manually pause the agent (owner takeover from the dashboard). */
  @Post(':id/pause')
  @HttpCode(HttpStatus.OK)
  async pause(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<{ ok: true }> {
    await this.conversations.getConversation(user.businessId, id);
    await this.takeover.manualPause(id, user.businessId);
    return { ok: true };
  }

  /** Record an opt-out received by phone, email, or another support channel. */
  @Post(':id/whatsapp-opt-out')
  @HttpCode(HttpStatus.OK)
  async whatsappOptOut(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<{ ok: true }> {
    const conversation = await this.conversations.getConversation(user.businessId, id);
    if (conversation.channel !== 'WHATSAPP' || !conversation.phoneNumberId || !conversation.customerPhone) {
      throw new BadRequestException('WhatsApp opt-out requires a WhatsApp conversation');
    }
    const sender = await this.credentials.resolveByPhoneNumberId(conversation.phoneNumberId);
    if (sender?.businessId !== user.businessId) {
      throw new NotFoundException('WhatsApp sender is no longer connected to this business');
    }
    await this.recipientPolicy.setSubscription(
      conversation.phoneNumberId, conversation.customerPhone, false, new Date(),
    );
    return { ok: true };
  }
}
