import { z } from 'zod';
import type { CheckoutDiscountEvidence, ProviderCheckoutDiscounts } from './adapters.js';
import type { CartLineWithCatalog, CheckoutPlan } from './checkout.js';
import { sellbaseError } from './errors.js';
import { multiplyAmount, sumAmounts } from './money.js';
import { calculateTotals, type Totals } from './pricing.js';
import { amount, currency, id } from './schemas/common.js';
import { taxSettings, type TaxSettings } from './schemas/store.js';

const frozenLine = z.object({
  line_id: id,
  variant_id: id,
  product_id: id,
  unit_price_amount: amount,
  quantity: z.number().int().positive(),
  subtotal_amount: amount,
});
const providerDiscount = z.object({
  discount_id: z.string().min(1),
  coupon_id: z.string().min(1),
  promotion_code_id: z.string().min(1).nullable(),
});
const allocation = z.object({
  provider_line_id: z.string().min(1),
  line_id: id,
  subtotal_amount: amount,
  discount_amount: amount,
  total_amount: amount,
});
export const hostedDiscountSelection = z.object({
  provider_session_id: z.string().min(1),
  amount: amount,
  discount_amount: amount,
  shipping_amount: amount,
  discounts: z.array(providerDiscount).max(1),
  lines: z.array(allocation).min(1).max(100),
});
export const hostedDiscountContext = z.object({
  mode: z.literal('stripe_hosted'),
  currency,
  tax: taxSettings,
  shipping_amount: amount,
  lines: z.array(frozenLine).min(1).max(100),
  selected: hostedDiscountSelection.optional(),
});
export type HostedDiscountContext = z.infer<typeof hostedDiscountContext>;

/** These settings preserve the existing gross-price model without a synthetic tax line. */
export function hostedDiscountTaxSupported(tax: TaxSettings): boolean {
  return tax.mode === 'inclusive' || tax.rate_bps === 0;
}

export function canUseHostedDiscounts(input: {
  configuredCurrency: string | undefined;
  storeCurrency: string;
  cartCurrency: string;
  tax: TaxSettings;
  codes: readonly string[];
  appliedDiscountCount: number;
  lineCount: number;
}): boolean {
  return Boolean(
    input.configuredCurrency &&
    input.configuredCurrency === input.storeCurrency &&
    input.configuredCurrency === input.cartCurrency &&
    hostedDiscountTaxSupported(input.tax) &&
    input.codes.length === 0 &&
    input.appliedDiscountCount === 0 &&
    input.lineCount > 0 &&
    input.lineCount <= 100,
  );
}

const invalid = () =>
  sellbaseError(
    'VALIDATION_ERROR',
    'Stripe discounts do not match the reserved checkout.',
    'Reconcile the signed Session, complete bound line allocation and frozen pricing before retrying.',
  );

export function freezeHostedDiscounts(input: {
  currency: string;
  tax: TaxSettings;
  lines: readonly CartLineWithCatalog[];
  plan: CheckoutPlan;
}): HostedDiscountContext {
  if (
    !hostedDiscountTaxSupported(input.tax) ||
    input.plan.totals.applied_discounts.length !== 0 ||
    input.plan.totals.discount_amount !== 0 ||
    input.lines.length !== input.plan.totals.lines.length
  )
    throw invalid();
  const context = hostedDiscountContext.parse({
    mode: 'stripe_hosted',
    currency: input.currency,
    tax: input.tax,
    shipping_amount: input.plan.totals.shipping_amount,
    lines: input.lines.map((line, i) => ({
      line_id: line.cart_item_id,
      variant_id: line.variant_id,
      product_id: line.product_id,
      unit_price_amount: line.unit_price_amount,
      quantity: line.quantity,
      subtotal_amount: input.plan.totals.lines[i]?.subtotal_amount,
    })),
  });
  if (new Set(context.lines.map((line) => line.line_id)).size !== context.lines.length)
    throw invalid();
  return context;
}

/** The context is carried inside totals JSON; published SQL ignores its additional key. */
export function hasHostedDiscounts(totals: unknown): boolean {
  return typeof totals === 'object' && totals !== null && 'stripe_hosted_discounts' in totals;
}

export function discountContextFrom(totals: unknown): HostedDiscountContext {
  if (!hasHostedDiscounts(totals)) throw invalid();
  return hostedDiscountContext.parse(
    (totals as { stripe_hosted_discounts: unknown }).stripe_hosted_discounts,
  );
}

const evidenceSchema = z.object({
  store_id: id,
  checkout_session_id: id,
  line_amount: amount,
  discount_amount: amount,
  shipping_amount: amount,
  tax_amount: amount,
});
const providerSchema = evidenceSchema.extend({
  provider_session_id: z.string().min(1),
  currency,
  amount,
  discounts: z.array(providerDiscount).max(1),
  lines: z
    .array(
      allocation.extend({
        store_id: id,
        checkout_session_id: id,
        currency,
        quantity: z.number().int().positive(),
        tax_amount: amount,
      }),
    )
    .min(1)
    .max(100),
});

/** Only signed evidence plus a complete server-retrieved allocation may reprice an order. */
export function verifyHostedDiscounts(input: {
  context: unknown;
  store_id: string;
  checkout_session_id: string;
  provider_session_id: string;
  currency: string;
  amount: number;
  shipping_amount: number;
  evidence: CheckoutDiscountEvidence | undefined;
  provider: ProviderCheckoutDiscounts | null;
}) {
  const context = hostedDiscountContext.parse(input.context);
  const evidence = evidenceSchema.parse(input.evidence);
  const provider = providerSchema.parse(input.provider);
  const gross = sumAmounts(context.lines.map((line) => line.subtotal_amount));
  if (
    !hostedDiscountTaxSupported(context.tax) ||
    context.currency !== input.currency ||
    provider.currency !== input.currency ||
    provider.provider_session_id !== input.provider_session_id ||
    evidence.store_id !== input.store_id ||
    provider.store_id !== input.store_id ||
    evidence.checkout_session_id !== input.checkout_session_id ||
    provider.checkout_session_id !== input.checkout_session_id ||
    evidence.line_amount !== gross ||
    provider.line_amount !== gross ||
    evidence.discount_amount !== provider.discount_amount ||
    evidence.shipping_amount !== input.shipping_amount ||
    provider.shipping_amount !== input.shipping_amount ||
    evidence.tax_amount !== 0 ||
    provider.tax_amount !== 0 ||
    provider.amount !== input.amount ||
    provider.lines.length !== context.lines.length ||
    new Set(context.lines.map((line) => line.line_id)).size !== context.lines.length ||
    new Set(provider.lines.map((line) => line.line_id)).size !== provider.lines.length ||
    new Set(provider.lines.map((line) => line.provider_line_id)).size !== provider.lines.length ||
    (provider.discount_amount > 0 && provider.discounts.length !== 1)
  )
    throw invalid();
  const byId = new Map(provider.lines.map((line) => [line.line_id, line]));
  const lines = context.lines.map((frozen) => {
    const actual = byId.get(frozen.line_id);
    if (
      frozen.subtotal_amount !== multiplyAmount(frozen.unit_price_amount, frozen.quantity) ||
      !actual ||
      actual.store_id !== input.store_id ||
      actual.checkout_session_id !== input.checkout_session_id ||
      actual.currency !== input.currency ||
      actual.quantity !== 1 ||
      actual.subtotal_amount !== frozen.subtotal_amount ||
      actual.discount_amount > actual.subtotal_amount ||
      actual.tax_amount !== 0 ||
      actual.total_amount !== actual.subtotal_amount - actual.discount_amount
    )
      throw invalid();
    return actual;
  });
  const discount = sumAmounts(lines.map((line) => line.discount_amount));
  if (
    discount !== provider.discount_amount ||
    input.amount !== gross - discount + input.shipping_amount
  )
    throw invalid();
  // Use the existing tax calculator on discounted gross weights. Restore original
  // quantities/subtotals afterwards; provider allocation owns the discount cents.
  const taxed = calculateTotals({
    currency: context.currency,
    lines: lines.map((line) => ({
      id: line.line_id,
      unit_price_amount: line.total_amount,
      quantity: 1,
    })),
    shipping_amount: input.shipping_amount,
    tax: context.tax,
  });
  const totals: Totals = {
    ...taxed,
    subtotal_amount: gross,
    line_discount_amount: discount,
    discount_amount: discount,
    lines: context.lines.map((frozen, i) => ({
      id: frozen.line_id,
      unit_price_amount: frozen.unit_price_amount,
      quantity: frozen.quantity,
      subtotal_amount: frozen.subtotal_amount,
      discount_amount: lines[i]?.discount_amount ?? 0,
      total_amount: lines[i]?.total_amount ?? 0,
      tax_amount: taxed.lines[i]?.tax_amount ?? 0,
    })),
  };
  if (totals.total_amount !== input.amount) throw invalid();
  const selected = hostedDiscountSelection.parse({
    provider_session_id: provider.provider_session_id,
    amount: input.amount,
    discount_amount: discount,
    shipping_amount: input.shipping_amount,
    discounts: provider.discounts,
    lines,
  });
  return { context, totals, selected };
}
