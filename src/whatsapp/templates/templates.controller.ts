import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CreateTemplateDto } from './dto/create-template.dto';
import { TemplatesService } from './templates.service';

/**
 * Manage WhatsApp message templates for the signed-in tenant.
 *
 * - All endpoints scope by `businessId` from the JWT, never from the body.
 * - Tenant must have completed Embedded Signup (waba_id + access token in DB).
 * - Read path is Redis-cached 60s; write path busts the cache and the webhook
 *   handler busts it on `message_template_status_update` events.
 */
@Controller('whatsapp/templates')
@UseGuards(JwtAuthGuard)
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.templates.listTemplates(user.businessId);
  }

  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateTemplateDto,
  ) {
    return this.templates.createTemplate(user.businessId, dto);
  }

  @Delete(':name')
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('name') name: string,
  ) {
    return this.templates.deleteTemplate(user.businessId, name);
  }
}
