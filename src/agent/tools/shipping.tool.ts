import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import type { ShippingService } from '../../shipping/shipping.service';

interface ShippingToolContext {
  businessId: string;
  /** Customer-side defaults the agent can fall back to when the customer
   *  hasn't yet given a full address. */
  customerPhone: string;
  customerName?: string;
}

/**
 * Quote tool — the agent calls this first when a customer asks about
 * shipping costs. Inputs are kept loose because customers rarely volunteer a
 * full street address up front; we fill in placeholders so the provider can
 * still produce a quote keyed on country/city/weight/value.
 */
export function createGetShippingQuotesTool(
  shipping: ShippingService,
  ctx: ShippingToolContext,
) {
  return tool(
    async ({
      destination_country,
      destination_city,
      total_weight_kg,
      total_value_usd,
    }) => {
      try {
        const quotes = await shipping.quote(ctx.businessId, {
          // Seller's address — for quoting, a country-only origin is fine.
          // The actual booking call uses the full warehouse address.
          origin: {
            name: 'Sender',
            phone: '0000000000',
            line1: 'Seller warehouse',
            city: 'Lagos',
            country: 'NG',
          },
          destination: {
            name: ctx.customerName ?? 'Customer',
            phone: ctx.customerPhone,
            line1: '— address to be confirmed —',
            city: destination_city,
            country: destination_country,
          },
          items: [
            {
              description: 'Order items',
              quantity: 1,
              weightKg: total_weight_kg,
              valueUsd: total_value_usd,
            },
          ],
        });
        return JSON.stringify({
          success: true,
          quotes: quotes.map((q) => ({
            provider: q.providerId,
            service: q.serviceName,
            amount: q.amount,
            currency: q.currency,
            eta_days: q.estimatedDeliveryDays,
          })),
        });
      } catch (err) {
        return JSON.stringify({
          success: false,
          error: (err as Error).message,
        });
      }
    },
    {
      name: 'get_shipping_quotes',
      description:
        'Get shipping rate quotes from the seller to the customer. Call AFTER the customer has named the destination country and city, AND you know the total order weight (kg) and value (USD). Returns an array of { provider, service, amount, currency, eta_days }.',
      schema: z.object({
        destination_country: z
          .string()
          .length(2)
          .describe("Destination country (ISO 2-letter code, e.g. 'NG')"),
        destination_city: z
          .string()
          .min(1)
          .describe('Destination city'),
        total_weight_kg: z
          .number()
          // .min(0) not .positive(): Gemini function-calling rejects the
          // `exclusiveMinimum` keyword that Zod .positive() emits.
          .min(0)
          .describe('Estimated total parcel weight in kilograms (> 0)'),
        total_value_usd: z
          .number()
          .nonnegative()
          .describe('Declared total order value in USD (for customs)'),
      }),
    },
  );
}

/**
 * Book a shipment for an existing PAID order. The agent should only call this
 * AFTER:
 *   (1) the order is paid (verify_payment returns paid:true),
 *   (2) the customer has confirmed the carrier/quote from get_shipping_quotes,
 *   (3) the seller has shippingEnabled=true (service throws otherwise).
 */
export function createCreateShipmentForOrderTool(
  shipping: ShippingService,
  ctx: ShippingToolContext,
) {
  return tool(
    async ({ order_id, selected_quote_provider_id, destination }) => {
      try {
        const created = await shipping.book(ctx.businessId, {
          origin: {
            name: 'Sender',
            phone: '0000000000',
            line1: 'Seller warehouse',
            city: 'Lagos',
            country: 'NG',
          },
          destination: {
            name: destination.name ?? ctx.customerName ?? 'Customer',
            phone: destination.phone ?? ctx.customerPhone,
            line1: destination.line1,
            line2: destination.line2,
            city: destination.city,
            state: destination.state,
            postalCode: destination.postal_code,
            country: destination.country,
          },
          items: [
            {
              description: `Order ${order_id.slice(-6)}`,
              quantity: 1,
              weightKg: 1,
              valueUsd: 0,
            },
          ],
          selectedQuoteProviderId: selected_quote_provider_id,
          orderRef: order_id,
        });
        return JSON.stringify({
          success: true,
          tracking_number: created.trackingNumber,
          label_url: created.labelUrl,
          amount: created.amount,
          currency: created.currency,
        });
      } catch (err) {
        return JSON.stringify({
          success: false,
          error: (err as Error).message,
        });
      }
    },
    {
      name: 'create_shipment_for_order',
      description:
        'Book a shipment for a paid order using a quote previously returned by get_shipping_quotes. Returns the carrier tracking number + label URL.',
      schema: z.object({
        order_id: z
          .string()
          .describe('Order ID returned by create_payment_link'),
        selected_quote_provider_id: z
          .string()
          .describe(
            'The `provider` field from the chosen entry in get_shipping_quotes',
          ),
        destination: z.object({
          name: z.string().optional(),
          phone: z.string().optional(),
          line1: z.string(),
          line2: z.string().optional(),
          city: z.string(),
          state: z.string().optional(),
          postal_code: z.string().optional(),
          country: z.string().length(2),
        }),
      }),
    },
  );
}

/**
 * Look up a shipment by the carrier tracking number and return its latest
 * event. The agent should call this when the customer asks "where is my
 * order?" / "what's my tracking?".
 */
export function createTrackShipmentTool(
  shipping: ShippingService,
  ctx: ShippingToolContext,
) {
  return tool(
    async ({ tracking_number }) => {
      try {
        // Use the list endpoint to locate by tracking number — small N per tenant.
        const all = await shipping.listForTenant(ctx.businessId, {
          page: 1,
          limit: 100,
        });
        const match = all.items.find(
          (s) => s.trackingNumber === tracking_number,
        );
        if (!match) {
          return JSON.stringify({
            success: false,
            found: false,
            error: 'No shipment found with that tracking number.',
          });
        }
        const fresh = await shipping.refreshTracking(ctx.businessId, match.id);
        const latest = fresh[fresh.length - 1] ?? null;
        return JSON.stringify({
          success: true,
          found: true,
          status: match.status,
          tracking_number: match.trackingNumber,
          carrier: match.providerId,
          latest_event: latest
            ? {
                status: latest.status,
                detail: latest.statusDetail,
                location: latest.location,
                at: latest.occurredAt.toISOString(),
              }
            : null,
        });
      } catch (err) {
        return JSON.stringify({
          success: false,
          error: (err as Error).message,
        });
      }
    },
    {
      name: 'track_shipment',
      description:
        'Look up a shipment by its carrier tracking number and return its latest status / location event.',
      schema: z.object({
        tracking_number: z
          .string()
          .min(3)
          .describe('Carrier tracking number from create_shipment_for_order'),
      }),
    },
  );
}
