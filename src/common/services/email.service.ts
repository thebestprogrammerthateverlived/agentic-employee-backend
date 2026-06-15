import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import nodemailer, { type Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';

import { EnvConfig } from '../config/env.config';

interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter?: Transporter<SMTPTransport.SentMessageInfo>;

  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  async sendMail(message: MailMessage): Promise<void> {
    const info = await this.getTransporter().sendMail({
      from: this.getFromAddress(),
      ...message,
    });

    this.logger.log(`Email sent to ${message.to}; messageId=${info.messageId}`);
  }

  private getTransporter(): Transporter<SMTPTransport.SentMessageInfo> {
    if (this.transporter) {
      return this.transporter;
    }

    const user = this.config.get('EMAIL_SMTP_USER', { infer: true });
    const pass = this.config.get('EMAIL_SMTP_PASS', { infer: true });

    if (!user || !pass) {
      throw new ServiceUnavailableException(
        'Email delivery is not configured. Set EMAIL_SMTP_USER and EMAIL_SMTP_PASS.',
      );
    }

    this.transporter = nodemailer.createTransport({
      host: this.config.get('EMAIL_SMTP_HOST', { infer: true }),
      port: this.config.get('EMAIL_SMTP_PORT', { infer: true }),
      secure: this.config.get('EMAIL_SMTP_SECURE', { infer: true }),
      auth: { user, pass },
    });

    return this.transporter;
  }

  private getFromAddress(): string {
    return (
      this.config.get('EMAIL_FROM', { infer: true }) ??
      this.config.get('EMAIL_SMTP_USER', { infer: true }) ??
      'AgentEmployee'
    );
  }
}
