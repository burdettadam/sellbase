import {
  derivePaymentStatus,
  formatMoney,
  sellbaseError,
  type NormalizedRefundEvent,
  type PaymentsAdapter,
  type ProviderRefund,
  type RefundOperation,
} from '@sellbase/core';
import type { Sql, TransactionSql } from 'postgres';
import type { Deps } from './deps.js';

interface PaymentRow {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
}
interface RefundRow {
  id: string;
  store_id: string;
  payment_id: string;
  amount: number;
  reason: string;
  status: 'pending' | 'succeeded' | 'failed';
  provider_refund_id: string | null;
  reconciliation_version: number | null;
  notify_customer: boolean | null;
  provider: string | null;
  provider_account_id: string | null;
  provider_mode: 'test' | 'live' | null;
  provider_payment_id: string | null;
  currency: string | null;
  order_id: string | null;
  actor_type: 'staff' | 'token' | 'system' | null;
  created_by: string | null;
  revision: string;
}
export interface RefundOrder {
  id: string;
  store_id: string;
  currency: string;
  total_amount: number;
  amount_paid: number;
  amount_refunded: number;
}
export interface PreparedProviderRefund {
  payment: PaymentRow;
  refunds: RefundRow[];
  current: ProviderRefund;
}

function invalid(message: string) {
  return sellbaseError(
    'VALIDATION_ERROR',
    message,
    'Reconcile this refund with its original payment in Stripe before retrying.',
  );
}

function retryRefund() {
  return sellbaseError(
    'INTERNAL_ERROR',
    'The refund changed while its provider state was being checked.',
    'Retry this webhook so the current provider state can be read again.',
  );
}

async function paymentForRefund(
  sql: Sql | TransactionSql,
  storeId: string,
  provider: string,
  providerPaymentId: string,
) {
  const [payment] = await sql<PaymentRow[]>`
    select p.id, p.order_id, p.amount, p.currency::text as currency, p.status
      from sellbase.payments p join sellbase.orders o on o.id = p.order_id
     where p.store_id = ${storeId} and o.store_id = ${storeId}
       and p.provider = ${provider} and p.provider_payment_id = ${providerPaymentId}`;
  return payment;
}

async function refundsForPayment(sql: Sql | TransactionSql, paymentId: string) {
  return sql<RefundRow[]>`
    select id, store_id, payment_id, amount, reason, status, provider_refund_id,
           reconciliation_version, notify_customer, provider, provider_account_id,
           provider_mode, provider_payment_id, currency::text as currency,
           order_id, actor_type, created_by,
           xmin::text || ':' || ctid::text as revision
      from sellbase.refunds where payment_id = ${paymentId} order by id`;
}

function fingerprint(refunds: readonly RefundRow[]) {
  return JSON.stringify(
    refunds.map((refund) => [
      refund.id,
      refund.payment_id,
      refund.amount,
      refund.status,
      refund.provider_refund_id,
      refund.revision,
    ]),
  );
}

/** V1 claims must keep the same complete recovery context on every settlement path. */
function recoveryOperation(
  refund: RefundRow,
  storeId: string,
  provider: string,
  payment: PaymentRow,
  providerPaymentId: string,
): RefundOperation | null {
  if (refund.reconciliation_version === null) return null;
  if (
    refund.reconciliation_version !== 1 ||
    refund.store_id !== storeId ||
    refund.payment_id !== payment.id ||
    refund.order_id !== payment.order_id ||
    refund.provider !== provider ||
    refund.provider_payment_id !== providerPaymentId ||
    refund.currency !== payment.currency ||
    !refund.provider_account_id ||
    (refund.provider_mode !== 'test' && refund.provider_mode !== 'live') ||
    typeof refund.notify_customer !== 'boolean' ||
    !refund.actor_type ||
    (refund.actor_type === 'system' ? refund.created_by !== null : !refund.created_by)
  ) {
    throw invalid('The refund no longer matches its immutable recovery context.');
  }
  return {
    refund_id: refund.id,
    store_id: storeId,
    order_id: payment.order_id,
    provider_payment_id: providerPaymentId,
    amount: refund.amount,
    currency: payment.currency,
    provider_account_id: refund.provider_account_id,
    provider_mode: refund.provider_mode,
  };
}

/**
 * Observe the ledger before provider I/O. The transaction compares this snapshot
 * again after locking the order, so a slower provider response cannot overwrite
 * a newer observation. No network request holds a database connection or lock.
 */
export async function prepareProviderRefund(
  deps: Deps,
  storeId: string,
  provider: string,
  adapter: PaymentsAdapter,
  event: NormalizedRefundEvent,
): Promise<PreparedProviderRefund | null> {
  if (event.store_id && event.store_id !== storeId) {
    throw invalid('The refund claim belongs to another store.');
  }
  const payment = await paymentForRefund(deps.sql, storeId, provider, event.provider_payment_id);
  const refunds = payment ? await refundsForPayment(deps.sql, payment.id) : [];
  const bound = refunds.filter((refund) => refund.provider_refund_id === event.provider_refund_id);
  const claimed = event.refund_id
    ? refunds.find((refund) => refund.id === event.refund_id)
    : undefined;
  if (bound.length > 1 || (bound[0] && claimed && bound[0].id !== claimed.id)) {
    throw invalid('The provider refund and local claim refer to different refunds.');
  }
  const candidate = bound[0] ?? claimed;
  const operation =
    payment && candidate
      ? recoveryOperation(candidate, storeId, provider, payment, event.provider_payment_id)
      : null;
  if ((operation && !adapter.lookupRefund) || (!operation && !adapter.retrieveRefund)) {
    throw sellbaseError(
      'INTERNAL_ERROR',
      'The payment adapter cannot reconcile provider refunds.',
      'Deploy an adapter with current refund retrieval and durable lookup before enabling refund webhooks.',
    );
  }
  let current: ProviderRefund;
  try {
    if (operation) {
      // This bounded read verifies the original account/mode, PaymentIntent and
      // every operation metadata field, just as the durable recovery worker does.
      if (!candidate || !adapter.lookupRefund)
        throw new Error('The recoverable refund reader is unavailable.');
      const found = await adapter.lookupRefund({
        ...operation,
        provider_refund_id: event.provider_refund_id,
      });
      if (!found || found.provider_refund_id !== event.provider_refund_id) {
        throw new Error('The provider did not confirm the bound refund operation.');
      }
      current = {
        provider_refund_id: found.provider_refund_id,
        provider_payment_id: operation.provider_payment_id,
        amount: operation.amount,
        currency: operation.currency,
        status: found.status,
        refund_id: operation.refund_id,
        store_id: operation.store_id,
        notify_customer: candidate.notify_customer === true,
      };
    } else {
      if (!adapter.retrieveRefund) throw new Error('The current refund reader is unavailable.');
      current = await adapter.retrieveRefund(event.provider_refund_id);
    }
  } catch {
    // Provider diagnostics can contain private data. Keep the receipt uncommitted
    // and let the provider retry; a failed read is never a financial outcome.
    throw sellbaseError(
      'INTERNAL_ERROR',
      'The current refund outcome could not be confirmed.',
      'Check the connected Stripe account and retry this webhook.',
    );
  }
  if (
    current.provider_refund_id !== event.provider_refund_id ||
    current.provider_payment_id !== event.provider_payment_id ||
    current.amount !== event.amount ||
    current.currency !== event.currency ||
    (event.refund_id && event.refund_id !== current.refund_id) ||
    (event.store_id && event.store_id !== current.store_id)
  ) {
    throw invalid('The retrieved refund does not match the signed event identity.');
  }
  if (
    (current.store_id && current.store_id !== storeId) ||
    (current.payment_store_id && current.payment_store_id !== storeId)
  ) {
    throw invalid('The refund payment belongs to another store.');
  }
  if (!payment) {
    if (current.payment_kind === 'live_check' && !current.refund_id) return null;
    if (current.store_id === storeId || current.payment_store_id === storeId) {
      throw sellbaseError(
        'INTERNAL_ERROR',
        'The refund arrived before its Sellbase payment was recorded.',
        'Replay the payment webhook, then retry this refund webhook.',
      );
    }
    return null; // An unrelated payment on the same Stripe account.
  }
  return { payment, refunds, current };
}

/** Caller owns the order lock; all local refund finalizers use this path. */
export async function applyRefundState(
  tx: TransactionSql,
  order: RefundOrder,
  refund: Pick<RefundRow, 'id' | 'amount' | 'reason' | 'status' | 'provider_refund_id'>,
  next: { provider_refund_id: string; status: RefundRow['status'] },
  options: {
    actor_type: 'staff' | 'token' | 'system' | 'webhook';
    actor_id: string | null;
    notify: boolean;
    provider_event_id?: string;
    created?: boolean;
  },
) {
  if (refund.provider_refund_id && refund.provider_refund_id !== next.provider_refund_id) {
    throw invalid('The refund is already bound to a different provider refund.');
  }
  const changed = Boolean(options.created) || refund.status !== next.status;
  const unchanged = !changed && refund.provider_refund_id === next.provider_refund_id;
  // Even an authoritative observation with no financial change supersedes older
  // in-flight reads. UPDATE advances the xmin/ctid tuple fence independently of
  // the updated_at trigger's transaction-start timestamp. An accepted observation
  // also supersedes any active durable-recovery read. Clearing its lease makes
  // both stale worker settlement and defer fail their attempt/lease fence.
  await tx`
    update sellbase.refunds
       set status = ${next.status}, provider_refund_id = ${next.provider_refund_id},
           reconcile_locked_at = case when reconciliation_version = 1
             then null else reconcile_locked_at end,
           reconcile_checked_at = case when reconciliation_version = 1
             then now() else reconcile_checked_at end,
           reconcile_next_attempt_at = case
             when reconciliation_version = 1 and ${next.status} = 'pending'
             then now() + interval '1 minute' else reconcile_next_attempt_at end,
           reconcile_last_error = case when reconciliation_version = 1
             then case when ${next.status} = 'pending'
               then 'The provider has not confirmed a terminal refund outcome.'
               else null end
             else reconcile_last_error end
     where id = ${refund.id} and store_id = ${order.store_id}`;
  if (unchanged) return 'refund_unchanged';

  const [totals] = await tx<{ refunded: number }[]>`
    select coalesce(sum(r.amount), 0)::bigint as refunded
      from sellbase.refunds r join sellbase.payments p on p.id = r.payment_id
     where p.order_id = ${order.id} and p.store_id = ${order.store_id}
       and r.store_id = ${order.store_id} and r.status = 'succeeded'`;
  const refunded = totals?.refunded ?? 0;
  if (!Number.isSafeInteger(refunded) || refunded < 0 || refunded > order.amount_paid) {
    throw invalid('Successful refunds exceed the recorded payment total.');
  }
  await tx`
    update sellbase.orders
       set amount_refunded = ${refunded},
           payment_status = ${derivePaymentStatus({
             total_amount: order.total_amount,
             amount_paid: order.amount_paid,
             amount_refunded: refunded,
           })}
     where id = ${order.id} and store_id = ${order.store_id}`;
  if (!changed) return 'refund_noted';

  // A refund can fail after initially succeeding. Reverse only its financial
  // effect; cancellation, restocking and fulfillment remain merchant actions.
  const type = next.status === 'succeeded' ? 'refund.created' : 'refund.updated';
  const data = {
    refund_id: refund.id,
    provider_refund_id: next.provider_refund_id,
    amount: refund.amount,
    previous_status: options.created ? null : refund.status,
    status: next.status,
    reason: refund.reason,
    ...(options.provider_event_id ? { provider_event_id: options.provider_event_id } : {}),
  };
  const message =
    next.status === 'succeeded'
      ? `Refunded ${formatMoney(refund.amount, order.currency)}: ${refund.reason}`
      : `Refund ${next.provider_refund_id} is ${next.status}; review its outcome in Stripe.`;
  await tx`
    insert into sellbase.order_events
      (store_id, order_id, type, message, data, actor_type, actor_id)
    values (${order.store_id}, ${order.id}, ${type}, ${message}, ${tx.json(data as never)},
            ${options.actor_type}, ${options.actor_id})`;
  await tx`
    insert into sellbase.audit_log
      (store_id, actor_type, actor_id, action, entity, entity_id, diff)
    values (${order.store_id}, ${options.actor_type}, ${options.actor_id}, ${type},
            'order', ${order.id}, ${tx.json(data as never)})`;
  await tx`select sellbase.emit_event(
    ${order.store_id}, ${type}, 'order', ${order.id},
    ${tx.json({ ...data, notify: next.status === 'succeeded' && options.notify } as never)})`;
  return next.status === 'succeeded' ? 'refund_recorded' : 'refund_updated';
}

/** Signed-event receipt and this effect commit in the same webhook transaction. */
export async function recordProviderRefund(
  tx: TransactionSql,
  storeId: string,
  provider: string,
  prepared: PreparedProviderRefund,
  eventId: string,
) {
  const current = prepared.current;
  const [order] = await tx<RefundOrder[]>`
    select id, store_id, currency::text as currency, total_amount, amount_paid, amount_refunded
      from sellbase.orders where id = ${prepared.payment.order_id} and store_id = ${storeId}
     for update`;
  if (!order) throw retryRefund();
  const payment = await paymentForRefund(tx, storeId, provider, current.provider_payment_id);
  if (
    !payment ||
    payment.id !== prepared.payment.id ||
    payment.order_id !== order.id ||
    payment.status !== 'succeeded'
  ) {
    throw invalid('The refund does not match a successful payment for this store.');
  }
  if (
    current.currency !== payment.currency ||
    current.currency !== order.currency ||
    !Number.isSafeInteger(current.amount) ||
    current.amount <= 0 ||
    current.amount > payment.amount
  ) {
    throw invalid('The refund amount or currency does not match its payment.');
  }
  const refunds = await refundsForPayment(tx, payment.id);
  if (fingerprint(refunds) !== fingerprint(prepared.refunds)) throw retryRefund();

  // The provider's immutable payment ID determines the order, never metadata.
  const bindings = await tx<{ id: string; payment_id: string; store_id: string }[]>`
    select r.id, r.payment_id, r.store_id
      from sellbase.refunds r join sellbase.payments p on p.id = r.payment_id
     where p.provider = ${provider} and r.provider_refund_id = ${current.provider_refund_id}`;
  if (
    bindings.length > 1 ||
    bindings.some((row) => row.payment_id !== payment.id || row.store_id !== storeId)
  ) {
    throw invalid('The provider refund identity is already bound to a different payment.');
  }
  const bound = refunds.find((row) => row.provider_refund_id === current.provider_refund_id);
  const claimed = current.refund_id
    ? refunds.find((row) => row.id === current.refund_id)
    : undefined;
  if (current.refund_id && (!claimed || current.store_id !== storeId)) {
    throw invalid('The explicit refund claim does not match this payment and store.');
  }
  if (bound && claimed && bound.id !== claimed.id) {
    throw invalid('The provider refund and local claim refer to different refunds.');
  }
  let refund = bound ?? claimed;
  if (refund) {
    recoveryOperation(refund, storeId, provider, payment, current.provider_payment_id);
  }
  if (refund && refund.amount !== current.amount) {
    throw invalid('The provider refund amount does not match its durable local claim.');
  }
  if (
    refunds.some(
      (row) => row.id !== refund?.id && row.status === 'pending' && row.provider_refund_id === null,
    )
  ) {
    throw invalid('This payment has an unbound refund with an uncertain provider outcome.');
  }
  const otherReserved = refunds.reduce(
    (sum, row) => (row.id !== refund?.id && row.status !== 'failed' ? sum + row.amount : sum),
    0,
  );
  const reserved = otherReserved + (current.status === 'failed' ? 0 : current.amount);
  if (!Number.isSafeInteger(reserved) || reserved > payment.amount) {
    throw invalid('Refunds exceed the remaining capacity of the original payment.');
  }
  const isNew = !refund;
  if (!refund) {
    const [created] = await tx<RefundRow[]>`
      insert into sellbase.refunds
        (store_id, payment_id, amount, reason, provider_refund_id, status)
      values (${storeId}, ${payment.id}, ${current.amount}, 'Stripe Dashboard refund',
              ${current.provider_refund_id}, 'pending')
      returning id, store_id, payment_id, amount, reason, status, provider_refund_id,
                reconciliation_version, notify_customer, provider, provider_account_id,
                provider_mode, provider_payment_id, currency::text as currency,
                order_id, actor_type, created_by,
                xmin::text || ':' || ctid::text as revision`;
    if (!created) throw new Error('Refund insert returned no row');
    refund = created;
  }
  const actorType = refund.reconciliation_version === 1 ? refund.actor_type : 'webhook';
  if (!actorType) throw invalid('The refund no longer matches its immutable recovery context.');
  return applyRefundState(tx, order, refund, current, {
    actor_type: actorType,
    actor_id: refund.reconciliation_version === 1 ? refund.created_by : null,
    // Recoverable claims use the persisted merchant notification choice. Stripe owns
    // external-refund receipts; this path must not send a second payment email.
    notify:
      refund.reconciliation_version === 1
        ? refund.notify_customer === true
        : Boolean(claimed && current.notify_customer),
    provider_event_id: eventId,
    created: isNew,
  });
}
