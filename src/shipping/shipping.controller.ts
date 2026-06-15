import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import {
  ArrangePickupDto,
  CreateShipmentDto,
  ListShipmentsDto,
  QuoteRequestDto,
  SetProductWeightDto,
  UpdateShippingSettingsDto,
} from './dto/shipping.dto';
import { ShippingService } from './shipping.service';

@Controller('shipping')
@UseGuards(JwtAuthGuard)
export class ShippingController {
  constructor(private readonly shipping: ShippingService) {}

  // ---- seller settings: warehouse address + shippingEnabled toggle ----

  @Get('settings')
  async getSettings(@CurrentUser() user: AuthenticatedUser) {
    return this.shipping.getSettings(user.businessId);
  }

  @Patch('settings')
  @HttpCode(HttpStatus.OK)
  async updateSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateShippingSettingsDto,
  ) {
    return this.shipping.updateSettings(user.businessId, dto);
  }

  // ---- per-product shipping weight (kg) ----

  @Patch('products/:id/weight')
  @HttpCode(HttpStatus.OK)
  async setProductWeight(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: SetProductWeightDto,
  ) {
    return this.shipping.setProductWeight(user.businessId, id, dto.weightKg);
  }

  @Post('quote')
  @HttpCode(HttpStatus.OK)
  async quote(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: QuoteRequestDto,
  ) {
    const quotes = await this.shipping.quote(user.businessId, {
      origin: dto.origin,
      destination: dto.destination,
      items: dto.items,
    });
    return { quotes };
  }

  @Post('shipments')
  @HttpCode(HttpStatus.CREATED)
  async book(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateShipmentDto,
  ) {
    const created = await this.shipping.book(user.businessId, {
      origin: dto.origin,
      destination: dto.destination,
      items: dto.items,
      selectedQuoteProviderId: dto.selectedQuoteProviderId,
      orderRef: dto.orderId,
    });
    return created;
  }

  // Owner clicks "Arrange pickup" on a paid order after packaging.
  @Post('orders/:orderId/arrange-pickup')
  @HttpCode(HttpStatus.CREATED)
  async arrangePickup(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId') orderId: string,
    @Body() dto: ArrangePickupDto,
  ) {
    return this.shipping.arrangePickupForOrder(
      user.businessId,
      orderId,
      dto.destination,
    );
  }

  @Get('shipments')
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() q: ListShipmentsDto,
  ) {
    return this.shipping.listForTenant(user.businessId, {
      page: q.page ?? 1,
      limit: q.limit ?? 20,
    });
  }

  @Get('shipments/:id')
  async getOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    return this.shipping.getForTenant(user.businessId, id);
  }

  @Post('shipments/:id/track')
  @HttpCode(HttpStatus.OK)
  async refreshTracking(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    const events = await this.shipping.refreshTracking(user.businessId, id);
    return { events };
  }
}
