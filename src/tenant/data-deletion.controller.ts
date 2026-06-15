import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';

import { DataDeletionService } from './data-deletion.service';
import { RequestDataDeletionDto } from './dto/request-data-deletion.dto';

/**
 * Meta/Facebook data deletion callback endpoint.
 *
 * To configure in Meta App Dashboard:
 * 1. Go to Settings > Basic
 * 2. Add "Data Deletion Request URL": https://your-domain.com/data-deletion/callback
 * 3. Meta will POST to this endpoint when users request deletion from their
 *    Facebook account settings
 *
 * This endpoint is PUBLIC (no auth) because Meta is the caller.
 */
@Controller('data-deletion')
export class DataDeletionController {
  constructor(private readonly dataDeletion: DataDeletionService) {}

  /**
   * Meta data deletion callback.
   *
   * Meta POSTs here when a user requests data deletion. We must respond
   * immediately with a confirmation_code and status URL.
   */
  @Post('callback')
  @HttpCode(HttpStatus.OK)
  async deletionCallback(
    @Body() dto: RequestDataDeletionDto,
  ): Promise<{ url: string; confirmation_code: string }> {
    return this.dataDeletion.requestDeletion(dto.signed_request);
  }

  /**
   * Public status check endpoint.
   *
   * Users can visit this page to see the status of their deletion request.
   * The frontend will render a simple status page at /data-deletion-status/:code
   */
  @Get('status/:confirmationCode')
  @HttpCode(HttpStatus.OK)
  async checkStatus(@Param('confirmationCode') confirmationCode: string) {
    return this.dataDeletion.checkDeletionStatus(confirmationCode);
  }
}
