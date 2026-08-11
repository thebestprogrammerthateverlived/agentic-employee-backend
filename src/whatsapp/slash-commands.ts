// WhatsApp native slash commands via "Conversational Components".
// Verified online 2026-07-15:
//   POST /{phone_number_id}/conversational_automation
//   { commands: [{ command_name, command_description }], prompts: [ice breakers],
//     enable_welcome_message: bool }
//   Limits: ≤30 commands (name ≤32, description ≤256), ≤4 ice breakers (≤80),
//   no emojis. When a user types "/" they see the command list; tapping one (or
//   an ice breaker) arrives as a normal text webhook whose body is "/command …".
// Refs: developers.facebook.com/docs/whatsapp/cloud-api/phone-numbers/conversational-components/

export interface WaCommand {
  command_name: string; // no leading slash; ≤32 chars, no spaces
  command_description: string; // ≤256 chars
}

// ---- Customer-facing (a business's own WhatsApp number) --------------------
export const CUSTOMER_COMMANDS: WaCommand[] = [
  { command_name: 'menu', command_description: 'Browse what we sell' },
  { command_name: 'track', command_description: 'Check your order status' },
  { command_name: 'pay', command_description: 'Get your payment link' },
  { command_name: 'help', command_description: 'See what I can do' },
  { command_name: 'human', command_description: 'Talk to a person' },
];
export const CUSTOMER_ICE_BREAKERS = [
  'See the menu',
  'Track my order',
  'Talk to a person',
];

// ---- Owner-facing (the platform control number) ----------------------------
export const OWNER_COMMANDS: WaCommand[] = [
  { command_name: 'menu', command_description: 'See what you can do here' },
  { command_name: 'stock', command_description: 'Update your stock' },
  { command_name: 'recall', command_description: 'Recall a customer' },
  { command_name: 'orders', command_description: 'Recent orders & payments' },
  { command_name: 'help', command_description: 'Get help or reach support' },
];
export const OWNER_ICE_BREAKERS = [
  'What can I do?',
  'Update my stock',
  'Recall a customer',
];

export interface ParsedSlashCommand {
  command: string; // lowercased, no slash
  args: string; // anything after the command word (trimmed)
}

/**
 * Parse a leading-slash command out of a message. Returns null when the message
 * isn't a slash command (so the caller falls through to the normal agent).
 * "/track 123" → { command: 'track', args: '123' }; "hello" → null.
 */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const t = (text ?? '').trim();
  if (!t.startsWith('/')) return null;
  const m = t.slice(1).match(/^([a-z0-9_-]+)\s*([\s\S]*)$/i);
  if (!m) return null;
  return { command: m[1].toLowerCase(), args: (m[2] ?? '').trim() };
}
