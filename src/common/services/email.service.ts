import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';

import { EnvConfig } from '../config/env.config';

interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/**
 * Email delivery over the Resend HTTP API (https://resend.com).
 *
 * We moved off SMTP (Gmail) because SMTP egress (ports 25/465/587) is blocked
 * on most networks and on Cloud Run, which produced `connect ETIMEDOUT ...:587`.
 * Resend sends over HTTPS (443), so it works locally and in production without
 * any port-blocking issues.
 *
 * Sending to real recipients requires a verified domain in Resend and an
 * `EMAIL_FROM` on that domain (e.g. "YourBiz <noreply@yourbiz.com>").
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private client?: Resend;

  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  async sendMail(message: MailMessage): Promise<void> {
    const { data, error } = await this.getClient().emails.send({
      from: this.getFromAddress(),
      to: message.to,
      subject: message.subject,
      text: message.text,
      ...(message.html ? { html: message.html } : {}),
    });

    // Resend reports failures in the response body (it does not throw on
    // 4xx/5xx). Surface them so callers/queues retry instead of silently
    // believing the mail was sent.
    if (error) {
      this.logger.error(
        `Resend send to ${message.to} failed: ${error.name} — ${error.message}`,
      );
      throw new ServiceUnavailableException(
        `Email delivery failed: ${error.message}`,
      );
    }

    this.logger.log(`Email sent to ${message.to}; id=${data?.id}`);
  }

  private getClient(): Resend {
    if (this.client) {
      return this.client;
    }

    const apiKey = this.config.get('RESEND_API_KEY', { infer: true });
    if (!apiKey) {
      throw new ServiceUnavailableException(
        'Email delivery is not configured. Set RESEND_API_KEY (https://resend.com/api-keys).',
      );
    }

    this.client = new Resend(apiKey);
    return this.client;
  }

  private getFromAddress(): string {
    const from = this.config.get('EMAIL_FROM', { infer: true });
    if (!from) {
      throw new ServiceUnavailableException(
        'EMAIL_FROM is not set. Resend requires a sender on your verified ' +
          'domain, e.g. "YourBiz <noreply@yourbiz.com>".',
      );
    }
    return from;
  }
}
