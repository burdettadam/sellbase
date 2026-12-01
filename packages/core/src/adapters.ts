import type { Address, PaymentMethod } from './schemas/index.js';

/**
 * Provider adapter contracts (SPEC §8, §9, §10). Implementations live in
 * packages/adapters; the API only talks to these interfaces. Adapters are the one
 * place where classes are allowed, but plain objects work too.
 */

// ── Payments ─────────────────────────────────────────────────────────────────

export interface CheckoutLineForProvider {
  /** Stable cart-line binding for opt-in provider discount reconciliation. */
  line_id?: string;
  title: string;
  quantity: number;
  /** Final per-line total after discounts, in minor units. */
  total_amount: number;
  image_url?: string;
}

export interface HostedShippingForProvider {
  allowed_countries: string[];
  /** Final fixed charges in the checkout currency, including local tax/discounts. */
  options: { id: string; label: string; amount: number }[];
}

/** Selected shipping evidence from a verified payment-provider event. */
export interface CheckoutShippingEvidence {
  store_id: string;
  checkout_session_id: string;
  provider_rate_id: string;
  amount: number;
  /** Session merchandise subtotal, including any precomputed tax line. */
  line_amount: number;
  tax_amount: number;
  discount_amount: number;
  address: Address;
}

export interface ProviderShippingRate {
  provider_rate_id: string;
  amount: number;
  currency: string;
  store_id: string;
  checkout_session_id: string;
  option_id: string;
}

/** Monetary evidence from the signed Checkout Session, before any provider reads. */
export interface CheckoutDiscountEvidence {
  store_id: string;
  checkout_session_id: string;
  line_amount: number;
  discount_amount: number;
  shipping_amount: number;
  tax_amount: number;
}

export interface ProviderCheckoutDiscount {
  discount_id: string;
  coupon_id: string;
  promotion_code_id: string | null;
}

export interface ProviderCheckoutDiscountLine {
  provider_line_id: string;
  line_id: string;
  store_id: string;
  checkout_session_id: string;
  currency: string;
  quantity: number;
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  total_amount: number;
}

/** Complete current provider allocation; the API binds it to its immutable context. */
export interface ProviderCheckoutDiscounts extends CheckoutDiscountEvidence {
  provider_session_id: string;
  currency: string;
  amount: number;
  discounts: ProviderCheckoutDiscount[];
  lines: ProviderCheckoutDiscountLine[];
}

export interface CreateCheckoutInput {
  /** Sellbase checkout session, or null for a balance payment on an existing order. */
  checkout_session_id: string | null;
  /** Balance payments: the order being paid. */
  order_id?: string;
  /** Live verification charge (no order): refunded as soon as it is paid. */
  live_check_id?: string;
  store_id: string;
  currency: string;
  amount_total: number;
  email: string;
  lines: CheckoutLineForProvider[];
  shipping_amount: number;
  hosted_shipping?: HostedShippingForProvider;
  /** Explicit connected-account promotion-code authority; never enabled by default. */
  discount_mode?: 'stripe_hosted';
  success_url: string;
  cancel_url: string;
  /** Target hold expiry. Providers with a longer minimum must confirm cancellation. */
  expires_at: Date;
  locale?: string;
  /** Idempotency key forwarded to the provider. */
  idempotency_key: string;
}

/**
 * Phase 1 uses `redirect` (Stripe Checkout). Phase 2 adds `embedded` (Elements / Bricks)
 * without changing callers (SPEC §19.4).
 */
export type CreateCheckoutResult =
  | { mode: 'redirect'; provider_session_id: string; url: string }
  | { mode: 'embedded'; provider_session_id: string; client_secret: string };

/** A completed session may still be awaiting an asynchronous payment or its webhook. */
export type CheckoutProviderStatus = 'open' | 'complete' | 'expired';

export interface ExpireCheckoutInput {
  /** Caller budget; an abort is an unknown provider outcome, never proof of expiry. */
  signal?: AbortSignal;
  provider_session_id: string;
  checkout_session_id: string;
  store_id: string;
}

export interface ProviderEvent {
  id: string;
  type: string;
  data: unknown;
  /** True for real-money events, false for test mode. */
  livemode?: boolean;
}

/** Verified current provider state; metadata can bind a claim, never select an order. */
export interface ProviderRefund {
  provider_refund_id: string;
  provider_payment_id: string;
  amount: number;
  currency: string;
  status: 'pending' | 'succeeded' | 'failed';
  refund_id?: string;
  store_id?: string;
  /** Store marker on an expanded payment, used only to detect not-yet-recorded payments. */
  payment_store_id?: string;
  /** Live-verification charges have no order ledger and are reconciled separately. */
  payment_kind?: 'live_check';
  notify_customer?: boolean;
}

export type NormalizedRefundEvent = ProviderRefund & {
  type: 'refund.updated';
  provider_event_id: string;
};

export type NormalizedPaymentEvent =
  | NormalizedRefundEvent
  | {
      type: 'checkout.paid';
      provider_event_id: string;
      checkout_session_id: string;
      provider_session_id?: string;
      provider_payment_id: string;
      method: PaymentMethod;
      amount: number;
      currency: string;
      raw: unknown;
      shipping?: CheckoutShippingEvidence;
      discounts?: CheckoutDiscountEvidence;
    }
  | {
      type: 'checkout.expired';
      provider_event_id: string;
      checkout_session_id: string;
      provider_session_id?: string;
    }
  | {
      type: 'order.balance_paid';
      provider_event_id: string;
      order_id: string;
      provider_session_id: string;
      provider_payment_id: string;
      method: PaymentMethod;
      amount: number;
      currency: string;
      raw: unknown;
    }
  | {
      type: 'checkout.pending';
      provider_event_id: string;
      checkout_session_id: string;
      provider_session_id?: string;
      method: PaymentMethod;
    }
  | {
      type: 'payment.failed';
      provider_event_id: string;
      checkout_session_id: string;
      provider_session_id?: string;
      reason: string;
    }
  | {
      type: 'live_check.paid';
      provider_event_id: string;
      live_check_id: string;
      provider_payment_id: string;
      amount: number;
      currency: string;
    };

/** Provider account as the owner sees it in the provider dashboard. */
export interface PaymentAccount {
  id: string;
  name: string | null;
  country: string;
  default_currency: string;
  mode: 'test' | 'live';
  charges_enabled: boolean;
  payouts_enabled: boolean;
  details_submitted: boolean;
}

/** Smallest charge the provider accepts, in minor units (Stripe's documented minimums). */
export const MIN_CHARGE: Record<string, number> = {
  MXN: 1000,
  USD: 50,
  EUR: 50,
  GBP: 30,
  CAD: 50,
  BRL: 50,
  COP: 200000,
  CLP: 50000,
};

export interface RefundOperation {
  refund_id: string;
  store_id: string;
  order_id: string;
  provider_payment_id: string;
  amount: number;
  currency: string;
  provider_account_id: string;
  provider_mode: 'test' | 'live';
}

export interface RefundLookupInput extends RefundOperation {
  provider_refund_id?: string | null;
  signal?: AbortSignal;
}

export interface RefundRequest {
  /** Optional durable Sellbase claim identity sent as provider metadata. */
  refund_id?: string;
  store_id?: string;
  notify_customer?: boolean;
  /** New recoverable order refunds; the same adapter verifies account() before the claim. */
  operation?: RefundOperation;
  provider_payment_id: string;
  amount: number;
  reason: string;
  idempotency_key: string;
}

export interface SandboxChargeInput {
  amount: number;
  currency: string;
  metadata: Record<string, string>;
  idempotency_key: string;
}

export interface SandboxChargeResult {
  provider_payment_id: string;
  method: PaymentMethod;
  amount: number;
  currency: string;
}

export interface RefundResult {
  provider_refund_id: string;
  status: 'pending' | 'succeeded' | 'failed';
}

export interface PaymentsAdapter {
  id: string;
  supportedMethods(country: string, currency: string): PaymentMethod[];
  createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult>;
  /** Retrieve the immutable provider rate and its checkout binding; never quote client input. */
  retrieveShippingRate?(provider_rate_id: string): Promise<ProviderShippingRate>;
  /** Retrieve the complete provider line allocation for an opted-in checkout. */
  retrieveCheckoutDiscounts?(providerSessionId: string): Promise<ProviderCheckoutDiscounts>;
  /**
   * Confirm a session's state, expiring it if still open. Only `expired` authorizes
   * releasing a hold. Errors (including 404s/timeouts) must never imply expiry.
   */
  expireCheckout?(input: ExpireCheckoutInput): Promise<CheckoutProviderStatus>;
  /** Throws if the signature is invalid. */
  verifyWebhook(req: Request, secret: string): Promise<ProviderEvent>;
  mapEvent(evt: ProviderEvent): NormalizedPaymentEvent | null;
  refund(input: RefundRequest): Promise<RefundResult>;
  /**
   * Read-only reconciliation must verify the original account, mode, payment and
   * operation identity. A complete no-match returns null; uncertainty never authorizes a POST.
   */
  lookupRefund?(input: RefundLookupInput): Promise<RefundResult | null>;
  /** Reads the current financial outcome; it must never initiate another refund. */
  retrieveRefund?(provider_refund_id: string): Promise<ProviderRefund>;
  /**
   * Test mode only: charges a provider test card server-side so `test_purchase` can run a
   * real payment without a browser. Must refuse with live credentials.
   */
  sandboxCharge?(input: SandboxChargeInput): Promise<SandboxChargeResult>;
  /** Checks credentials; the message explains what to fix. */
  test(): Promise<{ ok: boolean; message: string }>;
  /** Test or live credentials. */
  mode?(): 'test' | 'live';
  /** Account details for the doctor and the admin. */
  account?(options?: { signal?: AbortSignal }): Promise<PaymentAccount>;
  /**
   * Makes sure the provider sends the events Sellbase needs to `url`. Returns the signing
   * secret when it created the endpoint (the provider only reveals it once). Without a
   * stored secret an existing endpoint for the same URL is replaced.
   */
  ensureWebhook?(
    url: string,
    options: { haveSecret: boolean },
  ): Promise<{ endpoint_id: string; secret: string | null; created: boolean }>;
}

// ── Shipping ─────────────────────────────────────────────────────────────────

export interface Parcel {
  weight_g: number;
  length_cm: number;
  width_cm: number;
  height_cm: number;
}

export interface ShippingRate {
  id: string;
  carrier: string;
  service: string;
  amount: number;
  currency: string;
  estimated_days?: { min: number; max: number };
  /** e.g. pickup in store: no shipping address required. */
  requires_address: boolean;
}

export interface ShippingQuoteInput {
  from: Address | null;
  to: Address | null;
  parcels: Parcel[];
  currency: string;
  /** Merchandise subtotal after discounts, for "free over X" rules. */
  subtotal_amount: number;
}

export interface Label {
  carrier: string;
  service: string;
  tracking_number: string;
  tracking_url: string | null;
  label_url: string | null;
  rate_amount: number;
}

export type TrackingStatus =
  'label_created' | 'in_transit' | 'delivered' | 'exception' | 'returned';

export interface ShippingAdapter {
  id: string;
  quote(input: ShippingQuoteInput): Promise<ShippingRate[]>;
  createLabel?(input: { rateId: string; orderId: string }): Promise<Label>;
  track?(trackingNumber: string, carrier: string): Promise<{ status: TrackingStatus }>;
}

// ── Notifications ────────────────────────────────────────────────────────────

export interface NotifyMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  from?: string;
  reply_to?: string;
  /** Provider-level idempotency so retries never double send. */
  idempotency_key: string;
  attachments?: { filename: string; content_base64: string; content_type: string }[];
}

export interface NotifyAdapter {
  id: string;
  channel: 'email' | 'whatsapp' | 'sms';
  send(message: NotifyMessage): Promise<{ provider_message_id: string }>;
  test(): Promise<{ ok: boolean; message: string }>;
}
