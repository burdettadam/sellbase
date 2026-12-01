import {
  address,
  discountContextFrom,
  hasHostedDiscounts,
  hasHostedShipping,
  sellbaseError,
  verifyHostedDiscounts,
  verifyHostedShipping,
  type NormalizedPaymentEvent,
  type PaymentsAdapter,
  type ProviderCheckoutDiscounts,
  type ProviderShippingRate,
} from '@sellbase/core';
import type { TransactionSql } from 'postgres';
import type { Deps } from './deps.js';

type PaidCheckout = Extract<NormalizedPaymentEvent, { type: 'checkout.paid' }>;
const mismatch = () =>
  sellbaseError(
    'VALIDATION_ERROR',
    'Stripe discounts do not match the reserved checkout.',
    'Reconcile the original session, frozen prices and complete provider allocation before retrying.',
  );

/** Read all provider pages outside the transaction; the frozen snapshot is checked under lock. */
export async function prepareHostedDiscounts(
  deps: Deps,
  storeId: string,
  adapter: PaymentsAdapter,
  event: PaidCheckout,
): Promise<ProviderCheckoutDiscounts | null> {
  const [session] = await deps.sql<{ totals_snapshot: unknown }[]>`
    select totals_snapshot from sellbase.checkout_sessions
     where id = ${event.checkout_session_id} and store_id = ${storeId}
       and provider = ${adapter.id}`;
  if (!hasHostedDiscounts(session?.totals_snapshot)) {
    if (event.discounts) throw mismatch();
    return null;
  }
  discountContextFrom(session?.totals_snapshot);
  if (
    adapter.id !== 'stripe' ||
    !adapter.retrieveCheckoutDiscounts ||
    !event.discounts ||
    !event.provider_session_id
  )
    throw mismatch();
  return adapter.retrieveCheckoutDiscounts(event.provider_session_id);
}

/**
 * Shipping and discounts share one lock and one update. Never run the standalone
 * shipping updater for these sessions: it would replace the frozen discount context.
 */
export async function reconcileHostedDiscounts(
  tx: TransactionSql,
  storeId: string,
  provider: string,
  event: PaidCheckout,
  pricing: ProviderCheckoutDiscounts | null,
  rate: ProviderShippingRate | null,
) {
  const [session] = await tx<
    {
      status: string;
      pay_mode: string;
      currency: string;
      provider_session_id: string | null;
      shipping_selection: unknown;
      shipping_address: unknown;
      lines_snapshot: Record<string, unknown>[];
      totals_snapshot: unknown;
    }[]
  >`
    select status, pay_mode, currency::text as currency, provider_session_id,
           shipping_selection, shipping_address, lines_snapshot, totals_snapshot
      from sellbase.checkout_sessions
     where id = ${event.checkout_session_id} and store_id = ${storeId}
       and provider = ${provider} for update`;
  if (!session || !hasHostedDiscounts(session.totals_snapshot)) {
    if (pricing || event.discounts) throw mismatch();
    return null;
  }
  if (
    provider !== 'stripe' ||
    session.pay_mode !== 'full' ||
    !event.provider_session_id ||
    (session.provider_session_id && session.provider_session_id !== event.provider_session_id) ||
    event.currency !== session.currency ||
    !event.discounts ||
    !pricing
  )
    throw mismatch();
  const context = discountContextFrom(session.totals_snapshot);
  const hosted = hasHostedShipping(session.shipping_selection);
  if (!hosted && (event.shipping || rate)) throw mismatch();
  const shipping = hosted
    ? verifyHostedShipping({
        context: session.shipping_selection,
        store_id: storeId,
        checkout_session_id: event.checkout_session_id,
        currency: session.currency,
        amount: event.amount,
        discount_amount: event.discounts.discount_amount,
        shipping: event.shipping,
        rate,
      })
    : null;
  const verified = verifyHostedDiscounts({
    context,
    store_id: storeId,
    checkout_session_id: event.checkout_session_id,
    provider_session_id: event.provider_session_id,
    currency: session.currency,
    amount: event.amount,
    shipping_amount: shipping?.option.totals.shipping_amount ?? context.shipping_amount,
    evidence: event.discounts,
    provider: pricing,
  });
  const shippingSelection = shipping
    ? {
        ...shipping.selection,
        shipping_tax_amount: verified.totals.shipping_tax_amount,
      }
    : null;
  if (session.status === 'completed') {
    if (JSON.stringify(context.selected) !== JSON.stringify(verified.selected)) throw mismatch();
    if (shipping && shippingSelection) {
      const previous = shipping.context.selected;
      const storedAddress = address.safeParse(session.shipping_address);
      if (
        typeof previous !== 'object' ||
        previous === null ||
        Object.entries(shippingSelection).some(
          ([key, value]) => (previous as Record<string, unknown>)[key] !== value,
        ) ||
        !storedAddress.success ||
        JSON.stringify(storedAddress.data) !== JSON.stringify(shipping.address)
      )
        throw mismatch();
    }
    // A second event is acknowledged by order placement's existing idempotency,
    // but it cannot rewrite the paid order's discounts, delivery or address.
    return { shipping: null, discounts: null };
  }
  if (session.status !== 'open') {
    throw sellbaseError(
      'INVALID_TRANSITION',
      'This Stripe-discount checkout is no longer open.',
      'Reconcile the payment and retained reservation before retrying.',
    );
  }
  if (
    !Array.isArray(session.lines_snapshot) ||
    session.lines_snapshot.length !== context.lines.length
  )
    throw mismatch();
  const lines = session.lines_snapshot.map((line, index) => {
    const frozen = context.lines[index];
    const selected = verified.totals.lines[index];
    if (
      !frozen ||
      !selected ||
      line.variant_id !== frozen.variant_id ||
      line.product_id !== frozen.product_id ||
      line.quantity !== frozen.quantity ||
      line.unit_price_amount !== frozen.unit_price_amount ||
      line.total_amount !== frozen.subtotal_amount ||
      line.discount_amount !== 0
    )
      throw mismatch();
    return {
      ...line,
      discount_amount: selected.discount_amount,
      tax_amount: selected.tax_amount,
      total_amount: selected.total_amount,
    };
  });
  await tx`
    update sellbase.checkout_sessions
       set amount_total = ${verified.totals.total_amount},
           totals_snapshot = ${tx.json({
             ...verified.totals,
             stripe_hosted_discounts: { ...context, selected: verified.selected },
           } as never)},
           lines_snapshot = ${tx.json(lines as never)},
           shipping_address = ${shipping ? tx.json(shipping.address as never) : session.shipping_address === null ? null : tx.json(session.shipping_address as never)},
           shipping_selection = ${
             shipping && shippingSelection
               ? tx.json({
                   ...shipping.context,
                   selected: shippingSelection,
                 } as never)
               : session.shipping_selection === null
                 ? null
                 : tx.json(session.shipping_selection as never)
           }
     where id = ${event.checkout_session_id} and store_id = ${storeId}`;
  return { shipping: shippingSelection, discounts: verified.selected };
}
