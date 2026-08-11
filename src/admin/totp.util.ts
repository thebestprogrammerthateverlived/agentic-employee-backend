// Pure TOTP (RFC 6238) helpers for the super-admin login, built on `otpauth`
// (verified 2026-07-16 as an actively-maintained, minimal-dependency lib). No DI
// so both PlatformAdminService and the `admin:create` CLI can use them.

import * as OTPAuth from 'otpauth';

const ISSUER = 'AgentEmployee';

/** Build a TOTP instance for an admin (new random secret if none supplied). */
export function buildTotp(
  email: string,
  base32Secret?: string,
): { totp: OTPAuth.TOTP; secret: string } {
  const secret = base32Secret
    ? OTPAuth.Secret.fromBase32(base32Secret)
    : new OTPAuth.Secret({ size: 20 });
  const totp = new OTPAuth.TOTP({
    issuer: ISSUER,
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret,
  });
  return { totp, secret: secret.base32 };
}

/** The otpauth:// enrolment URI (encode as a QR for the authenticator app). */
export function totpUri(email: string, base32Secret: string): string {
  return buildTotp(email, base32Secret).totp.toString();
}

/** True when the 6-digit code is valid for the secret (±1 time-step tolerance). */
export function verifyTotpCode(email: string, base32Secret: string, code: string): boolean {
  const { totp } = buildTotp(email, base32Secret);
  const delta = totp.validate({ token: code.replace(/\D/g, ''), window: 1 });
  return delta !== null;
}
