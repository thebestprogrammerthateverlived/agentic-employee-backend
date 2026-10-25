import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';

import { DataDeletionService } from './data-deletion.service';
import { RequestDataDeletionDto } from './dto/request-data-deletion.dto';

/** Signed receipts; public deletion instructions remain the selected dashboard flow. */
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

  /** A verified Meta signature is not a verified business association. */
  @Post('deauthorize')
  @HttpCode(HttpStatus.OK)
  deauthorize(@Body() dto: RequestDataDeletionDto) {
    return this.dataDeletion.requestDeletion(dto.signed_request, 'DEAUTHORIZATION');
  }

  /** Public status contains no tenant or Facebook identity. */
  @Get('status/:confirmationCode')
  @HttpCode(HttpStatus.OK)
  async checkStatus(@Param('confirmationCode') confirmationCode: string) {
    return this.dataDeletion.checkDeletionStatus(confirmationCode);
  }
}
