import {
  address,
  hasHostedShipping,
  hostedShippingContext,
  sellbaseError,
  verifyHostedShipping,
  type NormalizedPaymentEvent,
  type PaymentsAdapter,
  type ProviderShippingRate,
} from '@sellbase/core';
import type { TransactionSql } from 'postgres';
import type { Deps } from './deps.js';

type PaidCheckout = Extract<NormalizedPaymentEvent, { type: 'checkout.paid' }>;

/** Provider I/O happens before opening the effect transaction, never while holding stock locks. */
export async function prepareHostedShipping(
  deps: Deps,
  storeId: string,
  adapter: PaymentsAdapter,
  event: PaidCheckout,
): Promise<ProviderShippingRate | null> {
  const [session] = await deps.sql<{ shipping_selection: unknown }[]>`
    select shipping_selection from sellbase.checkout_sessions
     where id = ${event.checkout_session_id} and store_id = ${storeId}
       and provider = ${adapter.id}`;
  if (!hasHostedShipping(session?.shipping_selection)) return null;
  hostedShippingContext.parse(session?.shipping_selection);
  if (adapter.id !== 'stripe' || !adapter.retrieveShippingRate || !event.shipping) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'Hosted shipping evidence is incomplete.',
      'Verify the Stripe session and update the payment adapter before retrying.',
    );
  }
  return adapter.retrieveShippingRate(event.shipping.provider_rate_id);
}

/** This runs in the same transaction as the webhook receipt and order placement. */
export async function reconcileHostedShipping(
  tx: TransactionSql,
  storeId: string,
  provider: string,
  event: PaidCheckout,
  rate: ProviderShippingRate | null,
) {
  if (!rate) return null;
  const [session] = await tx<
    {
      status: string;
      pay_mode: string;
      currency: string;
      provider_session_id: string | null;
      shipping_selection: unknown;
      shipping_address: unknown;
      lines_snapshot: Record<string, unknown>[];
    }[]
  >`
    select status, pay_mode, currency::text as currency, provider_session_id,
           shipping_selection, shipping_address, lines_snapshot
      from sellbase.checkout_sessions
     where id = ${event.checkout_session_id} and store_id = ${storeId}
       and provider = ${provider} for update`;
  if (!session || !hasHostedShipping(session.shipping_selection)) return null;
  if (
    provider !== 'stripe' ||
    session.pay_mode !== 'full' ||
    !event.provider_session_id ||
    (session.provider_session_id && session.provider_session_id !== event.provider_session_id) ||
    event.currency !== session.currency
  ) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'Hosted shipping checkout binding does not match.',
      'Reconcile the payment against its original store, session and currency.',
    );
  }
  const verified = verifyHostedShipping({
    context: session.shipping_selection,
    store_id: storeId,
    checkout_session_id: event.checkout_session_id,
    currency: session.currency,
    amount: event.amount,
    shipping: event.shipping,
    rate,
  });
  if (session.status === 'completed') {
    const previous = verified.context.selected;
    const storedAddress = address.safeParse(session.shipping_address);
    if (
      typeof previous !== 'object' ||
      previous === null ||
      !('provider_rate_id' in previous) ||
      previous.provider_rate_id !== verified.selection.provider_rate_id ||
      !storedAddress.success ||
      JSON.stringify(storedAddress.data) !== JSON.stringify(verified.address)
    ) {
      throw sellbaseError(
        'VALIDATION_ERROR',
        'Completed checkout shipping cannot change.',
        'Review the conflicting provider event; the existing order snapshot is immutable.',
      );
    }
    return null;
  }
  if (session.status !== 'open') {
    throw sellbaseError(
      'INVALID_TRANSITION',
      'This hosted checkout is no longer open.',
      'Reconcile the payment and retained reservation before retrying.',
    );
  }
  if (
    !Array.isArray(session.lines_snapshot) ||
    session.lines_snapshot.length !== verified.option.totals.lines.length
  ) {
    throw new Error('Hosted shipping line snapshot is inconsistent.');
  }
  const lines = session.lines_snapshot.map((line, index) => {
    const selectedLine = verified.option.totals.lines[index];
    if (
      !selectedLine ||
      line.total_amount !== selectedLine.total_amount ||
      line.quantity !== selectedLine.quantity ||
      line.unit_price_amount !== selectedLine.unit_price_amount ||
      line.discount_amount !== selectedLine.discount_amount
    ) {
      throw new Error('Hosted shipping changed a frozen merchandise line.');
    }
    return { ...line, tax_amount: selectedLine.tax_amount };
  });
  await tx`
    update sellbase.checkout_sessions
       set amount_total = ${verified.option.totals.total_amount},
           totals_snapshot = ${tx.json(verified.option.totals as never)},
           lines_snapshot = ${tx.json(lines as never)},
           shipping_address = ${tx.json(verified.address as never)},
           shipping_selection = ${tx.json({
             ...verified.context,
             selected: verified.selection,
           } as never)}
     where id = ${event.checkout_session_id} and store_id = ${storeId}`;
  return verified.selection;
}
