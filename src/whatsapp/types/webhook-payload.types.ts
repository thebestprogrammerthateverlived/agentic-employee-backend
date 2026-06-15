// Meta WhatsApp Cloud API v25.0 webhook payload shapes (subset we consume).
// Reference: docs/meta-whatsapp-api-reference.md and §9 of backendImpl.

export interface WebhookEnvelope {
  object: 'whatsapp_business_account';
  entry: WebhookEntry[];
}

export interface WebhookEntry {
  id: string; // WABA ID
  changes: WebhookChange[];
}

export interface WebhookChange {
  field: 'messages' | 'message_template_status_update' | string;
  value: WebhookChangeValue;
}

export interface WebhookChangeValue {
  messaging_product: 'whatsapp';
  metadata: {
    display_phone_number: string;
    phone_number_id: string;
  };
  contacts?: WebhookContact[];
  messages?: InboundMessage[];
  statuses?: MessageStatus[];
  errors?: WebhookError[];
}

export interface WebhookContact {
  profile: { name: string };
  wa_id: string; // bare digits, no '+'
}

export interface InboundMessage {
  from: string; // bare digits, no '+'
  id: string; // wamid....
  timestamp: string; // unix seconds (string)
  type:
    | 'text'
    | 'image'
    | 'audio'
    | 'video'
    | 'document'
    | 'sticker'
    | 'location'
    | 'contacts'
    | 'interactive'
    | 'button'
    | 'reaction'
    | 'system'
    | 'unsupported';
  text?: { body: string };
  image?: MediaPayload;
  audio?: MediaPayload;
  video?: MediaPayload;
  document?: MediaPayload;
  sticker?: MediaPayload;
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  interactive?: InteractiveReply;
  button?: { text: string; payload: string };
  context?: { from?: string; id?: string };
}

export interface MediaPayload {
  id: string; // media_id; fetch URL with GET /{media_id}
  mime_type: string;
  sha256: string;
  caption?: string;
}

export interface InteractiveReply {
  type: 'button_reply' | 'list_reply';
  button_reply?: { id: string; title: string };
  list_reply?: { id: string; title: string; description?: string };
}

export interface MessageStatus {
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: string;
  recipient_id: string;
  errors?: WebhookError[];
}

export interface WebhookError {
  code: number;
  title: string;
  message?: string;
  error_data?: { details?: string };
}

// ----- Sender / outbound payload shapes -----

export interface OutboundText {
  type: 'text';
  body: string;
  preview_url?: boolean;
}

export interface OutboundInteractiveButtons {
  type: 'interactive_buttons';
  body: string;
  buttons: { id: string; title: string }[]; // ≤3, title ≤20 chars
  header?: string;
  footer?: string;
}

export interface OutboundInteractiveList {
  type: 'interactive_list';
  body: string;
  buttonText: string;
  sections: {
    title?: string;
    rows: { id: string; title: string; description?: string }[]; // total ≤10
  }[];
  header?: string;
  footer?: string;
}

export interface OutboundCtaUrl {
  type: 'cta_url';
  body: string;
  buttonText: string;
  url: string;
  header?: string;
  footer?: string;
}

export interface OutboundTemplate {
  type: 'template';
  templateName: string;
  language: string;
  components?: unknown[]; // Meta's component[] structure
}

export type OutboundMessage =
  | OutboundText
  | OutboundInteractiveButtons
  | OutboundInteractiveList
  | OutboundCtaUrl
  | OutboundTemplate;
