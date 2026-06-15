import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { EnvConfig } from '../config/env.config';

/**
 * AES-256-GCM authenticated encryption for per-tenant secrets
 * (WhatsApp access tokens, Google refresh tokens).
 *
 * Wire format (base64): IV (12B) || AUTH_TAG (16B) || CIPHERTEXT
 * The key comes from ENCRYPTION_KEY (base64-encoded 32 bytes, validated at boot).
 */
@Injectable()
export class EncryptionService implements OnModuleInit {
  private readonly algorithm = 'aes-256-gcm';
  private readonly ivLength = 12; // GCM standard
  private readonly authTagLength = 16;
  private key!: Buffer;

  constructor(private readonly config: ConfigService<EnvConfig, true>) {}

  onModuleInit(): void {
    const raw = this.config.get('ENCRYPTION_KEY', { infer: true });
    this.key = Buffer.from(raw, 'base64');
    if (this.key.length !== 32) {
      throw new Error('ENCRYPTION_KEY must be 32 bytes after base64 decode');
    }
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(this.ivLength);
    const cipher = createCipheriv(this.algorithm, this.key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, ciphertext]).toString('base64');
  }

  decrypt(payload: string): string {
    const buf = Buffer.from(payload, 'base64');
    if (buf.length < this.ivLength + this.authTagLength) {
      throw new Error('Encrypted payload is too short');
    }
    const iv = buf.subarray(0, this.ivLength);
    const authTag = buf.subarray(this.ivLength, this.ivLength + this.authTagLength);
    const ciphertext = buf.subarray(this.ivLength + this.authTagLength);

    const decipher = createDecipheriv(this.algorithm, this.key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  }
}
