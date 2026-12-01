import { z } from 'zod';
import { planCheckout, type CheckoutPlan } from './checkout.js';
import type {
  CheckoutShippingEvidence,
  HostedShippingForProvider,
  ProviderShippingRate,
} from './adapters.js';
import { sellbaseError } from './errors.js';
import { address, amount, countryCode, currency } from './schemas/common.js';
import {
  stripeHostedShippingSettings,
  type StripeHostedShippingSettings,
} from './schemas/store.js';

const pricedLine = z.object({
  id: z.string(),
  unit_price_amount: amount,
  quantity: z.number().int().positive(),
  subtotal_amount: amount,
  discount_amount: amount,
  total_amount: amount,
  tax_amount: amount,
});

const frozenTotals = z.object({
  currency,
  lines: z.array(pricedLine),
  subtotal_amount: amount,
  line_discount_amount: amount,
  shipping_amount: amount,
  shipping_discount_amount: amount,
  discount_amount: amount,
  tax_mode: z.enum(['inclusive', 'exclusive']),
  tax_amount: amount,
  shipping_tax_amount: amount,
  total_amount: amount,
  applied_discounts: z.array(
    z.object({
      id: z.string(),
      code: z.string().nullable(),
      kind: z.enum(['percent', 'fixed', 'free_shipping']),
      amount,
    }),
  ),
  rejected_discounts: z.array(
    z.object({
      id: z.string(),
      code: z.string().nullable(),
      reason: z.enum(['DISCOUNT_NOT_APPLICABLE', 'DISCOUNT_MIN_SUBTOTAL_NOT_MET']),
      hint: z.string(),
    }),
  ),
});

export const hostedShippingContext = z
  .object({
    mode: z.literal('stripe_hosted'),
    allowed_countries: z.array(countryCode).min(1),
    base_amount: amount,
    options: z
      .array(
        z.object({
          id: z.string().min(1),
          label: z.string().min(1),
          amount,
          totals: frozenTotals,
        }),
      )
      .min(1)
      .max(5),
  })
  .loose();
export type HostedShippingContext = z.infer<typeof hostedShippingContext>;

/** Freeze all alternatives now; later catalog/configuration changes cannot reprice payment. */
export function planHostedShipping(
  input: Omit<Parameters<typeof planCheckout>[0], 'shipping_amount'>,
  rawSettings: StripeHostedShippingSettings,
): {
  plan: CheckoutPlan;
  context: HostedShippingContext;
  provider: HostedShippingForProvider;
} {
  const settings = stripeHostedShippingSettings.parse(rawSettings);
  if (settings.currency !== input.currency) {
    throw sellbaseError(
      'CURRENCY_MISMATCH',
      'Hosted delivery rates use another currency.',
      'Use merchant shipping or configure fixed rates for the checkout currency.',
    );
  }
  const base = planCheckout({ ...input, shipping_amount: 0 });
  if (!base.requires_shipping) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'This cart does not need hosted shipping.',
      'Use the ordinary checkout for digital-only or pickup-only items.',
    );
  }
  const plans = settings.options.map((option) =>
    planCheckout({ ...input, shipping_amount: option.amount }),
  );
  const options = settings.options.map((option, index) => {
    const plan = plans[index];
    if (!plan) throw new Error('Missing shipping option plan.');
    // Local exclusive tax may add a cent through aggregate rounding. The exact
    // difference from the fixed merchandise charge keeps every option balanced.
    return {
      id: option.id,
      label: option.label,
      amount: plan.totals.total_amount - base.totals.total_amount,
      totals: plan.totals,
    };
  });
  const first = plans[0];
  if (!first) throw new Error('No shipping options configured.');
  const context = hostedShippingContext.parse({
    mode: 'stripe_hosted',
    allowed_countries: settings.allowed_countries,
    base_amount: base.totals.total_amount,
    options,
  });
  return {
    plan: first,
    context,
    provider: {
      allowed_countries: settings.allowed_countries,
      options: context.options.map(({ id, label, amount }) => ({ id, label, amount })),
    },
  };
}

export function hasHostedShipping(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && 'mode' in value && value.mode === 'stripe_hosted'
  );
}

/** Pure verification; call only with a signed event and a server-retrieved provider rate. */
export function verifyHostedShipping(input: {
  context: unknown;
  store_id: string;
  checkout_session_id: string;
  currency: string;
  amount: number;
  /** Only the joint discount reconciler supplies a frozen opt-in discount. */
  discount_amount?: number;
  shipping: CheckoutShippingEvidence | undefined;
  rate: ProviderShippingRate | null;
}) {
  const context = hostedShippingContext.parse(input.context);
  const evidence = input.shipping;
  const rate = input.rate;
  const discount = input.discount_amount ?? 0;
  const invalid = () =>
    sellbaseError(
      'VALIDATION_ERROR',
      'Stripe shipping does not match the reserved checkout.',
      'Reconcile the signed session, delivery option, address and totals before retrying the webhook.',
    );
  if (!evidence || !rate) throw invalid();
  const selected = context.options.find((option) => option.id === rate.option_id);
  if (
    !selected ||
    evidence.store_id !== input.store_id ||
    evidence.checkout_session_id !== input.checkout_session_id ||
    rate.store_id !== input.store_id ||
    rate.checkout_session_id !== input.checkout_session_id ||
    rate.provider_rate_id !== evidence.provider_rate_id ||
    rate.currency !== input.currency ||
    selected.totals.currency !== input.currency ||
    rate.amount !== selected.amount ||
    evidence.amount !== selected.amount ||
    evidence.line_amount !== context.base_amount ||
    evidence.tax_amount !== 0 ||
    evidence.discount_amount !== discount ||
    !Number.isSafeInteger(discount) ||
    discount < 0 ||
    discount > context.base_amount ||
    !Number.isSafeInteger(input.amount) ||
    input.amount !== selected.totals.total_amount - discount ||
    input.amount !== context.base_amount - discount + selected.amount
  )
    throw invalid();
  const shippingAddress = address.safeParse(evidence.address);
  if (!shippingAddress.success || !context.allowed_countries.includes(shippingAddress.data.country))
    throw invalid();
  return {
    context,
    option: selected,
    address: shippingAddress.data,
    selection: {
      provider: 'stripe' as const,
      provider_rate_id: rate.provider_rate_id,
      option_id: selected.id,
      label: selected.label,
      currency: input.currency,
      amount: selected.amount,
      shipping_amount: selected.totals.shipping_amount,
      shipping_discount_amount: selected.totals.shipping_discount_amount,
      shipping_tax_amount: selected.totals.shipping_tax_amount,
    },
  };
}

