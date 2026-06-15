// Meta inbound `from` and `wa_id` come as bare digits ("2348012345678").
// Outbound `to` requires E.164 format with '+' ("+2348012345678").
// We standardise on E.164 for storage and DB matching everywhere.

const E164_RE = /^\+\d{8,15}$/;

export function toE164(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('+')) {
    if (!E164_RE.test(trimmed)) {
      throw new Error(`Invalid phone format: ${raw}`);
    }
    return trimmed;
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new Error(`Invalid phone digit count: ${raw}`);
  }
  return `+${digits}`;
}

export function stripPlus(e164: string): string {
  return e164.startsWith('+') ? e164.slice(1) : e164;
}

export function isE164(value: string): boolean {
  return E164_RE.test(value);
}
