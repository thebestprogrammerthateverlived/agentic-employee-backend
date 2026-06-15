import { Injectable, NotFoundException } from '@nestjs/common';
// PDFKit ships its types separately; CommonJS interop is fine here.
import PDFDocument from 'pdfkit';

import { PrismaService } from '../common/services/prisma.service';

// Nigerian standard VAT rate — verified live 2026-05-28 via NRS portal + PwC
// tax summaries. Still 7.5% in 2026 (a planned bump to 12.5% was held back in
// parliament). When VAT is registered, we add this line; when not, we don't.
const NIGERIA_VAT_RATE = 0.075;

@Injectable()
export class ReceiptsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Generates a single-page A4 receipt PDF as a Buffer. Caller streams it to
   * the HTTP response or to email.
   *
   * IMPORTANT: the input `orderId` MUST be checked against `businessId` before
   * this is called (the controller does it via Prisma's businessId scope). We
   * re-fetch + re-check here as defense in depth.
   */
  async generatePdf(orderId: string, businessId: string): Promise<Buffer> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        payment: true,
        // shippingAmount/shippingLabel are folded into totalAmount at checkout
        // (see schema) — we surface them as a separate "Shipping" line so the
        // receipt total reconciles with what the customer actually paid.
        business: {
          select: {
            businessName: true,
            businessAddress: true,
            ownerEmail: true,
            ownerPhone: true,
            vatRegistered: true,
            vatNumber: true,
            receiptFooterNote: true,
          },
        },
      },
    });
    if (!order || order.businessId !== businessId) {
      throw new NotFoundException('Order not found');
    }

    return this.renderPdf(order);
  }

  private renderPdf(order: {
    id: string;
    createdAt: Date;
    customerName: string | null;
    customerPhone: string;
    deliveryAddress: string | null;
    totalAmount: number | { toString(): string };
    shippingAmount?: number | { toString(): string } | null;
    shippingLabel?: string | null;
    paymentStatus: string;
    items: Array<{
      productName: string;
      unitPrice: number | { toString(): string };
      quantity: number;
    }>;
    payment?: { txRef: string } | null;
    business: {
      businessName: string;
      businessAddress: string | null;
      ownerEmail: string | null;
      ownerPhone: string | null;
      vatRegistered: boolean;
      vatNumber: string | null;
      receiptFooterNote: string | null;
    };
  }): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 48 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // ---- Header ----
      doc.fontSize(18).text(order.business.businessName, { align: 'left' });
      doc.moveDown(0.2).fontSize(9);
      if (order.business.businessAddress) {
        doc.text(order.business.businessAddress);
      }
      if (order.business.ownerEmail) doc.text(order.business.ownerEmail);
      if (order.business.ownerPhone) doc.text(order.business.ownerPhone);

      // Title block
      doc.moveDown(0.8);
      doc.fontSize(22).text('RECEIPT', { align: 'right' });
      doc.fontSize(9).text(`Receipt no.: ${order.id}`, { align: 'right' });
      doc.text(`Date: ${order.createdAt.toISOString().slice(0, 10)}`, {
        align: 'right',
      });
      doc.text(`Status: ${order.paymentStatus}`, { align: 'right' });

      doc.moveDown(1);

      // ---- Customer ----
      doc.fontSize(11).text('Billed to', { underline: true });
      doc.fontSize(10);
      doc.text(order.customerName ?? '(no name)');
      doc.text(order.customerPhone);
      if (order.deliveryAddress) doc.text(order.deliveryAddress);

      doc.moveDown(1);

      // ---- Items table ----
      const subtotal = order.items.reduce(
        (acc, it) => acc + Number(it.unitPrice) * it.quantity,
        0,
      );

      const tableTop = doc.y;
      const colName = 48;
      const colQty = 320;
      const colUnit = 380;
      const colLine = 480;

      doc.fontSize(10).text('Item', colName, tableTop, { width: 260 });
      doc.text('Qty', colQty, tableTop, { width: 50, align: 'right' });
      doc.text('Unit', colUnit, tableTop, { width: 90, align: 'right' });
      doc.text('Line', colLine, tableTop, { width: 70, align: 'right' });
      doc
        .moveTo(48, tableTop + 16)
        .lineTo(550, tableTop + 16)
        .stroke();
      let y = tableTop + 24;
      for (const item of order.items) {
        const unit = Number(item.unitPrice);
        const line = unit * item.quantity;
        doc.text(item.productName, colName, y, { width: 260 });
        doc.text(String(item.quantity), colQty, y, { width: 50, align: 'right' });
        doc.text(formatMoney(unit), colUnit, y, { width: 90, align: 'right' });
        doc.text(formatMoney(line), colLine, y, { width: 70, align: 'right' });
        y += 18;
      }

      doc.moveTo(48, y).lineTo(550, y).stroke();
      y += 10;

      // ---- Totals ----
      const writeTotalRow = (label: string, value: string, bold = false) => {
        if (bold) doc.font('Helvetica-Bold');
        doc.text(label, colUnit - 60, y, { width: 140, align: 'right' });
        doc.text(value, colLine, y, { width: 70, align: 'right' });
        if (bold) doc.font('Helvetica');
        y += 16;
      };

      writeTotalRow('Subtotal', formatMoney(subtotal));

      let grandTotal = subtotal;

      // Shipping — folded into totalAmount at checkout but shown as its own line
      // so the receipt reconciles with what the customer paid. Skip when absent
      // or zero so service/in-store orders don't show a noisy ₦0.00 line.
      const shipping =
        order.shippingAmount != null ? Number(order.shippingAmount) : 0;
      if (Number.isFinite(shipping) && shipping > 0) {
        grandTotal += shipping;
        writeTotalRow(
          order.shippingLabel ? `Shipping (${order.shippingLabel})` : 'Shipping',
          formatMoney(shipping),
        );
      }

      if (order.business.vatRegistered) {
        const vat = Math.round(subtotal * NIGERIA_VAT_RATE * 100) / 100;
        grandTotal += vat;
        writeTotalRow(
          `VAT (${(NIGERIA_VAT_RATE * 100).toFixed(1)}%)`,
          formatMoney(vat),
        );
        if (order.business.vatNumber) {
          writeTotalRow('VAT #', order.business.vatNumber);
        }
      }
      // Use the stored totalAmount when present, but show the computed grand total
      // anyway so VAT-on receipts add up. (Order.totalAmount is the pre-VAT figure
      // captured at checkout — the displayed grand total is informational.)
      writeTotalRow('Total', formatMoney(grandTotal), true);

      y += 8;

      // ---- Payment ----
      doc.font('Helvetica').fontSize(10);
      doc.text('Payment', 48, y, { underline: true });
      y += 14;
      doc.text(`Method: Flutterwave`, 48, y);
      y += 14;
      if (order.payment?.txRef) {
        doc.text(`Transaction reference: ${order.payment.txRef}`, 48, y);
        y += 14;
      }

      // ---- Footer ----
      if (order.business.receiptFooterNote) {
        y += 16;
        doc.fontSize(9).text(order.business.receiptFooterNote, 48, y, {
          width: 500,
          align: 'center',
        });
      }

      doc.end();
    });
  }
}

function formatMoney(value: number): string {
  return value.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
