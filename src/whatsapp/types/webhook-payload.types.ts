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
    | 'order'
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
  order?: InboundOrder;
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

// Native WhatsApp cart checkout. When a customer adds catalog products to their
// in-chat cart and taps "Send", Meta delivers an `order` message describing the
// cart. There is NO native WhatsApp payment — we re-price from our own DB (our
// platform is the source of truth) and reply with a Flutterwave checkout link.
// `product_retailer_id` is the item's `retailer_id` in the linked Meta Commerce
// catalog (== our Product.metaRetailerId). `item_price` is what the customer saw
// in the catalog at cart time (informational — we charge our own current price).
// Ref: developers.facebook.com/.../whatsapp/catalogs/receive-responses (order webhook)
export interface InboundOrder {
  catalog_id: string;
  text?: string; // optional note the customer typed with the cart
  product_items: InboundOrderItem[];
}

export interface InboundOrderItem {
  product_retailer_id: string;
  quantity: number;
  item_price: number;
  currency: string;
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

// Plain image message (hosted URL + optional caption). Meta caches the linked
// asset ~10 min. Used for in-chat product photos.
// Ref: developers.facebook.com/.../whatsapp/messages/image-messages
export interface OutboundImage {
  type: 'image';
  link: string; // publicly reachable https URL (e.g. Cloudinary)
  caption?: string; // ≤1024 chars
}

export interface OutboundInteractiveButtons {
  type: 'interactive_buttons';
  body: string;
  buttons: { id: string; title: string }[]; // ≤3, title ≤20 chars
  // Text header (mutually exclusive with headerImageUrl — Meta allows ONE header).
  header?: string;
  // Image header (hosted URL). Turns a buttons message into a "product card":
  // photo on top, body text + reply buttons below. When set, `header` is ignored.
  // Ref: developers.facebook.com/.../whatsapp/messages/interactive-reply-buttons-messages
  headerImageUrl?: string;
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

// Interactive media carousel: 2–10 swipeable product image cards. Each card has
// an image header (required), body text (≤160 chars), and up to 3 quick_reply
// buttons (titles ≤20 chars each). Carousel-level header/body are optional.
// Ref: developers.facebook.com/.../whatsapp/messages/interactive-carousel-messages
export interface OutboundCarousel {
  type: 'carousel';
  headerText?: string;
  bodyText?: string;
  cards: Array<{
    imageUrl: string;
    bodyText: string;
    buttons: Array<{ id: string; title: string }>;
  }>;
}

export type OutboundMessage =
  | OutboundText
  | OutboundImage
  | OutboundInteractiveButtons
  | OutboundInteractiveList
  | OutboundCtaUrl
  | OutboundTemplate
  | OutboundCarousel;
