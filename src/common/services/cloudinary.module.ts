import { Global, Module } from '@nestjs/common';

import { CloudinaryService } from './cloudinary.service';

/**
 * Cloudinary signed-upload helper, exposed app-wide. @Global so the WhatsApp
 * webhook (and any future caller — receipts, brand assets) can inject
 * CloudinaryService without each module re-importing CloudinaryModule.
 */
@Global()
@Module({
  providers: [CloudinaryService],
  exports: [CloudinaryService],
})
export class CloudinaryModule {}
