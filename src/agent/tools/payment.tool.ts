import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import type { PaymentService } from '../../payment/payment.service';

interface PaymentToolContext {
  businessId: string;
  conversationId: string;
  customerPhone: string;
  customerName?: string;
}

/**
 * Generates a Flutterwave checkout URL for an order. The LLM should call this
 * only AFTER it has:
 *   (1) used `check_inventory` to find concrete product IDs + stock,
 *   (2) confirmed quantities with the customer,
 *   (3) collected a delivery address, and
 *   (4) gotten explicit confirmation ("yes, place the order").
 *
 * The tool returns a JSON string containing `orderId` and `checkoutUrl`; the
 * LLM must include the checkout URL in its text reply so the customer can pay.
 *
 * Money flow: Flutterwave splits at settlement — platform takes the configured
 * percentage commission (default 5%), seller's bank receives the remainder.
 */
export function createCreatePaymentLinkTool(
  payments: PaymentService,
  ctx: PaymentToolContext,
) {
  return tool(
    async ({ items, deliveryAddress, customerName, shipping_amount, shipping_label }) => {
      try {
        const result = await payments.createOrderPaymentLink({
          businessId: ctx.businessId,
          conversationId: ctx.conversationId,
          customerPhone: ctx.customerPhone,
          customerName: customerName ?? ctx.customerName,
          deliveryAddress,
          items,
          shippingAmount: shipping_amount,
          shippingLabel: shipping_label,
        });
        return JSON.stringify({
          success: true,
          orderId: result.orderId,
          checkoutUrl: result.checkoutUrl,
          publicTrackUrl: result.publicTrackUrl,
          message:
            'Payment link generated. Share the checkout URL with the customer in your reply so they can complete payment. After they pay, ALSO share the publicTrackUrl so they can track delivery.',
        });
      } catch (err) {
        return JSON.stringify({
          success: false,
          error: (err as Error).message,
        });
      }
    },
    {
      name: 'create_payment_link',
      description:
        'Generate a Flutterwave payment link for an order. Only call AFTER the customer has confirmed which products + quantities AND provided a delivery address. Returns a checkoutUrl to share in the reply.',
      schema: z.object({
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .describe(
                  'Product id OR the exact product name from check_inventory / list_products',
                ),
              // .min(1) not .positive(): Gemini function-calling rejects the
              // `exclusiveMinimum` keyword that Zod .positive() emits.
              quantity: z.number().int().min(1).describe('Quantity, at least 1'),
            }),
          )
          .min(1),
        deliveryAddress: z
          .string()
          .min(3)
          .describe("Customer's delivery address"),
        customerName: z
          .string()
          .optional()
          .describe("Customer's name (if mentioned during the chat)"),
        shipping_amount: z
          .number()
          .min(0)
          .optional()
          .describe(
            'Chosen shipping fee to add to the order total — the `amount` from the quote the customer picked in get_shipping_quotes. Omit entirely if shipping does not apply (pickup / digital / shipping disabled).',
          ),
        shipping_label: z
          .string()
          .optional()
          .describe(
            'Carrier/service name for the chosen shipping rate — the `service` from get_shipping_quotes (e.g. "DHL Express"). Omit if no shipping.',
          ),
      }),
    },
  );
}

/**
 * Reads the DB-stored payment status for an order. The Flutterwave webhook is
 * the authoritative source — this tool just reads what the webhook has already
 * recorded. Use when the customer says "I paid" or asks about their order.
 */
export function createVerifyPaymentTool(
  payments: PaymentService,
  businessId: string,
) {
  return tool(
    async ({ orderId }) => {
      try {
        const r = await payments.verifyOrderPayment(businessId, orderId);
        return JSON.stringify({
          success: true,
          paid: r.paid,
          paymentStatus: r.paymentStatus,
          orderStatus: r.orderStatus,
          message: r.paid
            ? 'Payment confirmed.'
            : `Payment is ${r.paymentStatus}. The webhook may not have fired yet — ask the customer to wait a moment, then check again.`,
        });
      } catch (err) {
        return JSON.stringify({
          success: false,
          error: (err as Error).message,
        });
      }
    },
    {
      name: 'verify_payment',
      description:
        'Check whether an order has been paid. Use when the customer says "I paid" or "have you received my payment". Pass the orderId returned by create_payment_link.',
      schema: z.object({
        orderId: z.string(),
      }),
    },
  );
}
