import { IsNotEmpty, IsString } from 'class-validator';

/**
 * Meta data deletion request callback payload.
 *
 * Meta POSTs a form-encoded body with ONLY `signed_request` — no email or
 * other fields. The user_id is inside the decoded signed_request payload.
 *
 * See: https://developers.facebook.com/docs/apps/delete-data/
 */
export class RequestDataDeletionDto {
  @IsString()
  @IsNotEmpty()
  signed_request!: string;
}
