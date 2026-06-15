export interface CartItem {
  productId: string;
  productName: string;
  unitPrice: number;
  quantity: number;
}

export interface AgentState {
  businessId: string;
  customerPhone: string;
  customerName?: string;
  conversationId: string;
  messages: { role: 'user' | 'assistant' | 'system' | 'tool'; content: string }[];
  currentMessage: string;
  messageType: string;
  businessName: string;
  aiTone: string;
  aiGreeting?: string;
  faq?: Record<string, string>;
  customInstructions?: string;
  productCategories: string[];
  intent?: 'browse' | 'purchase' | 'payment_query' | 'general' | 'escalate';
  cartItems: CartItem[];
  deliveryAddress?: string;
  orderId?: string;
  paymentStatus?: string;
  responseText: string;
  responseType: 'text' | 'buttons' | 'list' | 'cta_url';
  awaitingInput: 'address' | 'confirmation' | 'quantity' | null;
  turnCount: number;
  shouldEscalate: boolean;
}

export function createInitialState(
  partial: Pick<AgentState, 'businessId' | 'customerPhone' | 'conversationId' | 'currentMessage' | 'messageType' | 'businessName' | 'aiTone'> &
    Partial<AgentState>,
): AgentState {
  return {
    messages: [],
    productCategories: [],
    cartItems: [],
    responseText: '',
    responseType: 'text',
    awaitingInput: null,
    turnCount: 0,
    shouldEscalate: false,
    ...partial,
  };
}
