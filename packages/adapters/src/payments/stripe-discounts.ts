import {
  sellbaseError,
  type CheckoutDiscountEvidence,
  type CreateCheckoutInput,
  type ProviderCheckoutDiscount,
  type ProviderCheckoutDiscounts,
  type ProviderEvent,
} from '@sellbase/core';
import type Stripe from 'stripe';
import { z } from 'zod';

/** Stripe payment-mode Checkout accepts at most 100 merchandise lines. */
export const STRIPE_DISCOUNT_MAX_LINES = 100;
const money = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const binding = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value.trim() === value);
const currency = z.string().regex(/^[a-z]{3}$/i);
const sessionId = z.string().regex(/^cs_[A-Za-z0-9_]+$/);
const lineId = z.string().regex(/^li_[A-Za-z0-9_]+$/);
const discountId = z.string().regex(/^di_[A-Za-z0-9_]+$/);
const promotionId = z.string().regex(/^promo_[A-Za-z0-9_]+$/);

function invalid(message: string): never {
  throw sellbaseError(
    'VALIDATION_ERROR',
    `Invalid Stripe checkout discounts: ${message}`,
    'Reconcile the Checkout Session, complete line allocations and frozen checkout bindings.',
  );
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) invalid('required provider fields are missing or invalid.');
  return parsed.data;
}

function sum(values: number[]): number {
  const total = values.reduce((result, value) => result + value, 0);
  if (!Number.isSafeInteger(total)) invalid('amounts exceed safe integer precision.');
  return total;
}

const createInput = z.object({
  discount_mode: z.literal('stripe_hosted'),
  checkout_session_id: binding,
  store_id: binding,
  order_id: z.never().optional(),
  live_check_id: z.never().optional(),
  currency,
  amount_total: money,
  shipping_amount: money,
  lines: z
    .array(
      z.object({
        line_id: binding,
        title: z.string().min(1),
        quantity: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        total_amount: money,
        image_url: z.string().optional(),
      }),
    )
    .min(1)
    .max(STRIPE_DISCOUNT_MAX_LINES),
});

/** Gross aggregate lines preserve split cents and the original local order quantity. */
export function stripeDiscountLineItems(
  input: CreateCheckoutInput,
): Stripe.Checkout.SessionCreateParams.LineItem[] {
  const value = parse(createInput, input);
  if (new Set(value.lines.map((line) => line.line_id)).size !== value.lines.length) {
    invalid('local line bindings must be unique.');
  }
  if (
    sum([...value.lines.map((line) => line.total_amount), value.shipping_amount]) !==
    value.amount_total
  ) {
    invalid('gross lines and shipping must equal the initial total; exclusive tax is unsupported.');
  }
  return value.lines.map((line) => ({
    quantity: 1,
    price_data: {
      currency: value.currency.toLowerCase(),
      unit_amount: line.total_amount,
      product_data: {
        name: line.quantity > 1 ? `${line.title} × ${line.quantity}` : line.title,
        ...(line.image_url ? { images: [line.image_url] } : {}),
        metadata: {
          sellbase_store_id: value.store_id,
          sellbase_checkout_session_id: value.checkout_session_id,
          sellbase_line_id: line.line_id,
        },
      },
    },
  }));
}

const metadata = z.object({
  sellbase_discount_mode: z.literal('stripe_hosted'),
  sellbase_store_id: binding,
  sellbase_checkout_session_id: binding,
  sellbase_payment_kind: z.never().optional(),
  sellbase_order_id: z.never().optional(),
  sellbase_live_check_id: z.never().optional(),
});

// The 2024-06-20 API embeds coupon directly. SDK 23's Discount.source is newer.
const appliedDiscount = z.object({
  id: discountId,
  object: z.literal('discount'),
  checkout_session: sessionId,
  coupon: z.object({ id: binding }),
  promotion_code: z.union([promotionId, z.object({ id: promotionId })]).nullable(),
});
const allocation = z.object({ amount: money, discount: appliedDiscount });
const breakdown = z.object({
  discounts: z.array(allocation).max(1),
  taxes: z.array(z.object({ amount: z.literal(0) })),
});
const session = z.object({
  id: sessionId,
  object: z.literal('checkout.session'),
  mode: z.literal('payment'),
  status: z.literal('complete'),
  payment_status: z.enum(['paid', 'no_payment_required']),
  payment_intent: z
    .string()
    .regex(/^pi_[A-Za-z0-9_]+$/)
    .nullable(),
  client_reference_id: binding,
  metadata,
  amount_subtotal: money,
  amount_total: money,
  currency,
  automatic_tax: z.object({ enabled: z.literal(false) }),
  // This rollout does not convert a frozen local currency after checkout creation.
  currency_conversion: z.null().optional(),
  total_details: z.object({
    amount_discount: money,
    amount_shipping: money.nullable(),
    amount_tax: z.literal(0),
    breakdown: breakdown
      .nullable()
      .transform((value) => value ?? { discounts: [], taxes: [] })
      .optional(),
  }),
  shipping_cost: z
    .object({
      amount_subtotal: money,
      amount_total: money,
      amount_tax: z.literal(0),
    })
    .nullable(),
});

function parseSession(value: unknown, requestedId?: string) {
  const result = parse(session, value);
  const totals = result.total_details;
  if (
    (requestedId !== undefined && result.id !== requestedId) ||
    result.client_reference_id !== result.metadata.sellbase_checkout_session_id
  )
    invalid('Session identity or checkout reference differs.');
  if (
    (result.payment_status === 'no_payment_required' && result.amount_total !== 0) ||
    (result.amount_total > 0 && !result.payment_intent)
  )
    invalid('payment status and amount disagree.');
  if (
    totals.amount_discount > result.amount_subtotal ||
    sum([result.amount_subtotal - totals.amount_discount, totals.amount_shipping ?? 0]) !==
      result.amount_total
  )
    invalid('Session subtotal, discount, shipping and total disagree.');
  const shipping = result.shipping_cost;
  if (
    (shipping === null && totals.amount_shipping !== null && totals.amount_shipping !== 0) ||
    (shipping !== null &&
      (shipping.amount_subtotal !== shipping.amount_total ||
        shipping.amount_total !== totals.amount_shipping))
  )
    invalid('shipping was discounted, taxed or omitted.');
  return result;
}

function evidence(value: z.infer<typeof session>): CheckoutDiscountEvidence {
  return {
    store_id: value.metadata.sellbase_store_id,
    checkout_session_id: value.metadata.sellbase_checkout_session_id,
    line_amount: value.amount_subtotal,
    discount_amount: value.total_details.amount_discount,
    shipping_amount: value.total_details.amount_shipping ?? 0,
    tax_amount: value.total_details.amount_tax,
  };
}

/** Read only authenticated paid-event fields; provider reads supply the line proof. */
export function stripeCheckoutDiscounts(event: ProviderEvent): CheckoutDiscountEvidence {
  const wrapper = parse(z.object({ object: z.unknown() }), event.data);
  return evidence(parseSession(wrapper.object));
}

const product = z.object({
  id: z.string().regex(/^prod_[A-Za-z0-9_]+$/),
  object: z.literal('product'),
  metadata: z.object({
    sellbase_store_id: binding,
    sellbase_checkout_session_id: binding,
    sellbase_line_id: binding,
  }),
});
const line = z.object({
  id: lineId,
  object: z.literal('item'),
  quantity: z.literal(1),
  currency,
  amount_subtotal: money,
  amount_discount: money,
  amount_tax: z.literal(0),
  amount_total: money,
  price: z.object({ currency, unit_amount: money, product }),
  discounts: z
    .array(allocation)
    .max(1)
    .nullable()
    .transform((value) => value ?? []),
});
const page = z.object({
  object: z.literal('list'),
  data: z.array(line).max(STRIPE_DISCOUNT_MAX_LINES),
  has_more: z.boolean(),
});

/** Require explicit pagination state and complete product/discount expansions. */
export function stripeDiscountLinePage(value: unknown) {
  return parse(page, value);
}

function discountReference(value: z.infer<typeof appliedDiscount>): ProviderCheckoutDiscount {
  return {
    discount_id: value.id,
    coupon_id: value.coupon.id,
    promotion_code_id:
      typeof value.promotion_code === 'string'
        ? value.promotion_code
        : (value.promotion_code?.id ?? null),
  };
}

function sameDiscount(left: ProviderCheckoutDiscount, right: ProviderCheckoutDiscount): boolean {
  return (
    left.discount_id === right.discount_id &&
    left.coupon_id === right.coupon_id &&
    left.promotion_code_id === right.promotion_code_id
  );
}

/** Validate complete provider allocations against the retrieved, completed Session. */
export function stripeProviderCheckoutDiscounts(
  value: unknown,
  rawLines: unknown[],
  requestedId: string,
): ProviderCheckoutDiscounts {
  const current = parseSession(value, requestedId);
  const details = current.total_details.breakdown;
  if (!details) invalid('Session discount breakdown was not expanded.');
  const lines = parse(z.array(line).min(1).max(STRIPE_DISCOUNT_MAX_LINES), rawLines);
  const expected = evidence(current);
  const applied = new Map<string, { reference: ProviderCheckoutDiscount; amount: number }>();
  for (const entry of details.discounts) {
    if (entry.discount.checkout_session !== current.id || applied.has(entry.discount.id)) {
      invalid('discount is duplicated or belongs to another Session.');
    }
    applied.set(entry.discount.id, {
      reference: discountReference(entry.discount),
      amount: entry.amount,
    });
  }
  if (sum(details.discounts.map((entry) => entry.amount)) !== expected.discount_amount) {
    invalid('Session discount breakdown does not equal its total.');
  }
  const providerIds = new Set<string>();
  const localIds = new Set<string>();
  const lineDiscounts = new Map<string, number>();
  const normalized = lines.map((item) => {
    const itemMetadata = item.price.product.metadata;
    if (providerIds.has(item.id) || localIds.has(itemMetadata.sellbase_line_id)) {
      invalid('provider or local line binding is duplicated.');
    }
    providerIds.add(item.id);
    localIds.add(itemMetadata.sellbase_line_id);
    if (
      itemMetadata.sellbase_store_id !== expected.store_id ||
      itemMetadata.sellbase_checkout_session_id !== expected.checkout_session_id ||
      item.currency.toUpperCase() !== current.currency.toUpperCase() ||
      item.price.currency.toUpperCase() !== current.currency.toUpperCase()
    )
      invalid('line store, checkout or currency differs from its Session.');
    if (
      item.price.unit_amount !== item.amount_subtotal ||
      item.amount_discount > item.amount_subtotal ||
      item.amount_subtotal - item.amount_discount !== item.amount_total ||
      sum(item.discounts.map((entry) => entry.amount)) !== item.amount_discount
    )
      invalid('line gross, discount and net amounts disagree.');
    for (const entry of item.discounts) {
      const known = applied.get(entry.discount.id);
      if (
        entry.discount.checkout_session !== current.id ||
        !known ||
        !sameDiscount(known.reference, discountReference(entry.discount))
      )
        invalid('line discount does not match the Session discount.');
      lineDiscounts.set(
        entry.discount.id,
        sum([lineDiscounts.get(entry.discount.id) ?? 0, entry.amount]),
      );
    }
    return {
      provider_line_id: item.id,
      line_id: itemMetadata.sellbase_line_id,
      store_id: itemMetadata.sellbase_store_id,
      checkout_session_id: itemMetadata.sellbase_checkout_session_id,
      currency: item.currency.toUpperCase(),
      quantity: item.quantity,
      subtotal_amount: item.amount_subtotal,
      discount_amount: item.amount_discount,
      tax_amount: item.amount_tax,
      total_amount: item.amount_total,
    };
  });
  for (const [id, entry] of applied) {
    if ((lineDiscounts.get(id) ?? 0) !== entry.amount)
      invalid('discount allocation is incomplete.');
  }
  if (
    sum(normalized.map((item) => item.subtotal_amount)) !== expected.line_amount ||
    sum(normalized.map((item) => item.discount_amount)) !== expected.discount_amount ||
    sum([...normalized.map((item) => item.total_amount), expected.shipping_amount]) !==
      current.amount_total
  )
    invalid('complete line allocations do not equal the Session totals.');
  return {
    ...expected,
    provider_session_id: current.id,
    currency: current.currency.toUpperCase(),
    amount: current.amount_total,
    discounts: [...applied.values()].map((entry) => entry.reference),
    lines: normalized,
  };
}
