import {
  address,
  sellbaseError,
  type CreateCheckoutInput,
  type ProviderEvent,
} from '@sellbase/core';
import type Stripe from 'stripe';
import { z } from 'zod';

const money = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const binding = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value.trim() === value);
const rateId = z.string().regex(/^shr_[A-Za-z0-9_]+$/);
const hostedConfig = z
  .object({
    allowed_countries: z
      .array(z.string().regex(/^[A-Z]{2}$/))
      .min(1)
      .max(250),
    options: z
      .array(
        z.object({
          id: binding,
          label: z.string().trim().min(1).max(100),
          amount: money,
        }),
      )
      .min(1)
      .max(5),
  })
  .refine(
    (value) => new Set(value.options.map((option) => option.id)).size === value.options.length,
    { message: 'Shipping option IDs must be unique.' },
  )
  .refine((value) => new Set(value.allowed_countries).size === value.allowed_countries.length, {
    message: 'Shipping countries must be unique.',
  });

function parseShipping<T>(schema: z.ZodType<T>, value: unknown, context: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      `Invalid Stripe hosted shipping ${context}.`,
      'Check the configured shipping options and the signed Checkout Session fields.',
      { fields: parsed.error.issues.map((issue) => issue.path.map(String).join('.')) },
    );
  }
  return parsed.data;
}

/** All option amounts already contain Sellbase's shipping tax/discount adjustments. */
export function stripeHostedShippingParams(
  input: CreateCheckoutInput,
): Pick<Stripe.Checkout.SessionCreateParams, 'shipping_address_collection' | 'shipping_options'> {
  if (
    !input.checkout_session_id ||
    input.order_id !== undefined ||
    input.live_check_id !== undefined
  ) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'Stripe hosted shipping requires a cart checkout session.',
      'Use hosted shipping on a cart checkout, not a balance payment or live check.',
    );
  }
  const checkoutSessionId = parseShipping(binding, input.checkout_session_id, 'checkout binding');
  const storeId = parseShipping(binding, input.store_id, 'store binding');
  const config = parseShipping(hostedConfig, input.hosted_shipping, 'configuration');
  if (input.shipping_amount !== config.options[0]?.amount) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'The initial shipping amount does not match the first Stripe shipping option.',
      'Recalculate the checkout using the first configured shipping option.',
    );
  }
  return {
    shipping_address_collection: { allowed_countries: config.allowed_countries },
    shipping_options: config.options.map((option) => ({
      shipping_rate_data: {
        type: 'fixed_amount',
        display_name: option.label,
        fixed_amount: { amount: option.amount, currency: input.currency.toLowerCase() },
        metadata: {
          sellbase_store_id: storeId,
          sellbase_checkout_session_id: checkoutSessionId,
          sellbase_shipping_option_id: option.id,
        },
      },
    })),
  };
}

const shippingDetails = z.object({
  // Preserve the recipient's full name; do not invent a given/family-name split.
  name: z.string().trim().min(1).max(100),
  address: z.object({
    line1: z.string().trim().min(1).max(200),
    line2: z.string().max(200).nullish(),
    city: z.string().trim().min(1).max(120),
    state: z.string().max(120).nullish(),
    postal_code: z.string().trim().min(1).max(20),
    country: z.string().regex(/^[A-Z]{2}$/),
  }),
});

const paidShipping = z
  .object({
    object: z.object({
      amount_subtotal: money,
      client_reference_id: binding,
      metadata: z.object({
        sellbase_shipping_mode: z.literal('stripe_hosted'),
        sellbase_discount_mode: z.literal('stripe_hosted').optional(),
        sellbase_store_id: binding,
        sellbase_checkout_session_id: binding,
      }),
      shipping_cost: z.object({
        amount_subtotal: money,
        amount_total: money,
        amount_tax: z.literal(0),
        shipping_rate: z.union([rateId, z.object({ id: rateId })]),
      }),
      // Provider tax is unsupported. A merchandise discount is allowed only when
      // the same signed Session opts into the separate allocation-proof contract.
      total_details: z.object({
        amount_shipping: money,
        amount_tax: z.literal(0),
        amount_discount: money,
      }),
      shipping_details: shippingDetails,
    }),
  })
  .refine(
    ({ object }) =>
      object.shipping_cost.amount_subtotal === object.shipping_cost.amount_total &&
      object.total_details.amount_shipping === object.shipping_cost.amount_total &&
      (object.total_details.amount_discount === 0 ||
        object.metadata.sellbase_discount_mode === 'stripe_hosted') &&
      object.client_reference_id === object.metadata.sellbase_checkout_session_id,
    { message: 'Stripe shipping totals and checkout references must match.' },
  );

/** Only call for an opted-in paid event; manual and expired events retain their old path. */
export function stripeCheckoutShipping(event: ProviderEvent) {
  const { object } = parseShipping(paidShipping, event.data, 'payment evidence');
  const shipping = object.shipping_details;
  return {
    store_id: object.metadata.sellbase_store_id,
    checkout_session_id: object.metadata.sellbase_checkout_session_id,
    provider_rate_id:
      typeof object.shipping_cost.shipping_rate === 'string'
        ? object.shipping_cost.shipping_rate
        : object.shipping_cost.shipping_rate.id,
    amount: object.shipping_cost.amount_total,
    // Merchandise lines plus any synthetic fixed tax line; shipping is separate.
    line_amount: object.amount_subtotal,
    tax_amount: object.total_details.amount_tax,
    discount_amount: object.total_details.amount_discount,
    address: address.parse({
      first_name: shipping.name,
      line1: shipping.address.line1,
      ...(shipping.address.line2 !== null && shipping.address.line2 !== undefined
        ? { line2: shipping.address.line2 }
        : {}),
      city: shipping.address.city,
      ...(shipping.address.state !== null && shipping.address.state !== undefined
        ? { state: shipping.address.state }
        : {}),
      postal_code: shipping.address.postal_code,
      country: shipping.address.country,
    }),
  };
}

const fixedRate = z.object({
  id: rateId,
  type: z.literal('fixed_amount'),
  fixed_amount: z.object({
    amount: money,
    currency: z.string().regex(/^[a-z]{3}$/i),
  }),
  metadata: z.object({
    sellbase_store_id: binding,
    sellbase_checkout_session_id: binding,
    sellbase_shipping_option_id: binding,
  }),
});

/** Fixed amounts cannot be updated in Stripe; the API also verifies these bindings. */
export function stripeShippingRate(value: unknown, requestedId: string) {
  const rate = parseShipping(fixedRate, value, 'rate');
  if (rate.id !== requestedId) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'Stripe returned a different Shipping Rate.',
      'Reconcile the selected Shipping Rate before retrying the event.',
    );
  }
  return {
    provider_rate_id: rate.id,
    amount: rate.fixed_amount.amount,
    currency: rate.fixed_amount.currency.toUpperCase(),
    store_id: rate.metadata.sellbase_store_id,
    checkout_session_id: rate.metadata.sellbase_checkout_session_id,
    option_id: rate.metadata.sellbase_shipping_option_id,
  };
}
