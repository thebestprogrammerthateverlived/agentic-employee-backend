import { IsOptional, IsString, MaxLength } from 'class-validator';

export class GetConversationDto {
  // Cursor for lightweight polling: when set, the response only includes
  // messages created after the message with this id. Used by the thread view
  // to incrementally append new turns without re-shipping the full transcript.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  messagesAfter?: string;
}
