import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class GetConversationDto {
  // Cursor for lightweight polling: when set, the response only includes
  // messages created after the message with this id. Used by the thread view
  // to incrementally append new turns without re-shipping the full transcript.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  messagesAfter?: string;

  // Cursor for loading OLDER messages (infinite scroll up): when set, the
  // response returns the page of messages created immediately BEFORE this
  // message id (oldest→newest), plus `hasMoreOlder`.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  messagesBefore?: string;

  // Page size for the message window (default 30, max 100). Applies to the
  // initial newest-window load and to `messagesBefore` older-page loads.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
