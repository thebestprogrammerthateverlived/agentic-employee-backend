export interface MigrationTemplatesReportPayload {
  total: number;
  survived: number;
  inReview: number;
  rejected: number;
  rejectedNames?: string[];
  ownerName?: string;
  businessName?: string;
}

export const migrationTemplatesReportTemplate = {
  email(p: MigrationTemplatesReportPayload) {
    let body =
      `Hi ${p.ownerName ?? 'there'},\n\n` +
      `Here is your template migration report for ${p.businessName ?? 'your store'}:\n\n` +
      `- Total templates found: ${p.total}\n` +
      `- Approved (migrated successfully): ${p.survived}\n` +
      `- Pending review: ${p.inReview}\n` +
      `- Rejected: ${p.rejected}\n`;
    if (p.rejectedNames?.length) {
      body += `\nRejected templates: ${p.rejectedNames.join(', ')}\n`;
    }
    if (p.rejected > 0) {
      body +=
        `\nRejected templates will need to be recreated from your dashboard's Templates page. ` +
        `Templates may be rejected if they no longer meet Meta's categorisation guidelines.\n`;
    }
    body += `\nYou can review and manage all your templates from the Templates page in your dashboard.`;
    return {
      subject: `Template migration report: ${p.survived} migrated, ${p.rejected} rejected`,
      body,
    };
  },
  whatsapp(p: MigrationTemplatesReportPayload) {
    return {
      body:
        `Template migration report: ${p.survived} of ${p.total} templates migrated successfully. ` +
        (p.rejected > 0
          ? `${p.rejected} rejected — check your dashboard.`
          : 'All templates are ready.'),
    };
  },
};
