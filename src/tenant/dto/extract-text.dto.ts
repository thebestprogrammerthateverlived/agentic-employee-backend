import { IsString, MaxLength, MinLength } from 'class-validator';

/** Body for POST /tenant/brand-doc/extract-text — a blob of business info the
 *  seller pasted. The service trims + caps it before sending to the LLM. */
export class ExtractTextDto {
  @IsString()
  @MinLength(1)
  // Generous upper bound to reject absurd payloads; the service further caps the
  // text it actually sends to the model.
  @MaxLength(200_000)
  text!: string;
}
