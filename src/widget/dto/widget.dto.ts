import { IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

import { MAX_MESSAGE_CHARS } from '../widget.constants';

export class OpenSessionDto {
  /** Public embed key from the seller's snippet. */
  @IsString()
  @Matches(/^wgt_[a-f0-9]{32}$/, { message: 'Invalid embed key' })
  embedKey!: string;

  /**
   * The visitor id this browser already holds, if any. Validated against the
   * minted format in the service — a caller-supplied value ends up as a Redis
   * key and a `customerRef`, so free text is never accepted.
   */
  @IsOptional()
  @IsString()
  @Matches(/^vis_[a-f0-9]{24}$/, { message: 'Invalid visitor id' })
  visitorId?: string;
}

export class WidgetMessageDto {
  @IsString()
  @Length(1, MAX_MESSAGE_CHARS)
  text!: string;

  /**
   * Free-form context the loader script may attach — current page URL, the
   * product being viewed. Reserved for the cart work (Phase 3+); accepted now so
   * that adding it later doesn't force every seller to re-paste their snippet.
   *
   * NOT yet passed to the agent. When it is, it must go through the same
   * untrusted-input treatment as the visitor's message: it comes from a web page
   * and is attacker-controllable.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  pageUrl?: string;
}
