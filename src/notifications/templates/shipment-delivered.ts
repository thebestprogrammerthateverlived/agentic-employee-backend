export interface ShipmentDeliveredPayload {
  orderRef?: string;
  customerName?: string | null;
  trackingNumber?: string;
  carrier?: string;
  shipmentId?: string;
  businessName?: string;
  ownerName?: string;
}

export const shipmentDeliveredTemplate = {
  email(p: ShipmentDeliveredPayload): { subject: string; body: string } {
    return {
      subject: `Order delivered — ${p.businessName ?? 'your store'}`,
      body:
        `Hi ${p.ownerName ?? 'there'},\n\n` +
        `Order ${p.orderRef ?? '(no linked order)'} has been delivered to ${p.customerName ?? 'the customer'}.\n\n` +
        (p.trackingNumber ? `Tracking: ${p.trackingNumber}\n` : '') +
        (p.carrier ? `Carrier: ${p.carrier}\n` : '') +
        (p.shipmentId ? `Shipment ID: ${p.shipmentId}\n` : ''),
    };
  },
  whatsapp(p: ShipmentDeliveredPayload): { body: string } {
    return {
      body: `Order ${p.orderRef ?? ''} delivered.${p.trackingNumber ? ` Tracking: ${p.trackingNumber}.` : ''}`,
    };
  },
};
