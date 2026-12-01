import {
  derivePaymentStatus,
  formatMoney,
  sellbaseError,
  type PaymentsAdapter,
  type RefundOperation,
  type RefundResult,
} from '@sellbase/core';
import type { Deps } from './deps.js';

type RefundStatus = RefundResult['status'];
interface RefundRow {
  id: string;
  store_id: string;
  payment_id: string;
  order_id: string;
  provider: string;
  provider_account_id: string;
  provider_mode: 'test' | 'live';
  provider_payment_id: string;
  provider_refund_id: string | null;
  currency: string;
  amount: number;
  reason: string;
  notify_customer: boolean;
  actor_type: 'staff' | 'token' | 'system';
  created_by: string | null;
  status: RefundStatus;
  reconciliation_version: number;
  reconcile_attempts: number;
  reconcile_locked_at: Date | null;
}
export interface RefundSettlement {
  status: RefundStatus;
  amount: number;
  provider_refund_id: string;
  /** True only for a newly applied terminal financial outcome. */
  applied: boolean;
}

function demand(ok: unknown, refundId: string): asserts ok {
  if (!ok) {
    throw sellbaseError(
      'INTERNAL_ERROR',
      'The refund state could not be confirmed.',
      'Keep the existing refund claim and reconcile its provider and local records.',
      { refund_id: refundId },
    );
  }
}

/** Finite provider budget, including a provider that ignores AbortSignal. */
async function providerDeadline<T>(
  action: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('Refund provider deadline or cancellation.'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  const timer = setTimeout(cancel, 5_000);
  if (parent?.aborted) cancel();
  else parent?.addEventListener('abort', cancel, { once: true });
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return action(controller.signal);
      }),
      aborted,
    ]);
    controller.signal.throwIfAborted();
    return value;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', cancel);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  }
}

/** Read from the same immutable adapter instance that will send the original POST. */
export async function refundProviderContext(
  adapter: PaymentsAdapter,
): Promise<Pick<RefundOperation, 'provider_account_id' | 'provider_mode'>> {
  const account = adapter.account;
  if (!account || !adapter.lookupRefund) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'The connected payment adapter cannot create recoverable refunds.',
      'Use an adapter that verifies its account and supports read-only refund lookup.',
    );
  }
  try {
    const verified = await providerDeadline((signal) => account.call(adapter, { signal }));
    if (
      !verified.id ||
      !['test', 'live'].includes(verified.mode) ||
      (adapter.mode && adapter.mode() !== verified.mode)
    )
      throw new Error('Invalid refund account identity.');
    return { provider_account_id: verified.id, provider_mode: verified.mode };
  } catch {
    throw sellbaseError(
      'INTERNAL_ERROR',
      'The refund provider account could not be verified.',
      'Check the connected provider account before requesting a refund.',
    );
  }
}

function operationOf(row: RefundRow): RefundOperation {
  return {
    refund_id: row.id,
    store_id: row.store_id,
    order_id: row.order_id,
    provider_payment_id: row.provider_payment_id,
    amount: row.amount,
    currency: row.currency,
    provider_account_id: row.provider_account_id,
    provider_mode: row.provider_mode,
  };
}

function sameOperation(row: RefundRow, expected: RefundOperation, provider: string) {
  return (
    row.reconciliation_version === 1 &&
    row.provider === provider &&
    row.id === expected.refund_id &&
    row.store_id === expected.store_id &&
    row.order_id === expected.order_id &&
    row.provider_payment_id === expected.provider_payment_id &&
    row.amount === expected.amount &&
    row.currency === expected.currency &&
    row.provider_account_id === expected.provider_account_id &&
    row.provider_mode === expected.provider_mode
  );
}

function retryDelay(attempt: number) {
  return Math.min(60 * 60_000, 60_000 * 2 ** Math.min(6, Math.max(0, attempt - 1)));
}

/** Both the original request and the worker must use this one finalizer. */
export async function settleRefund(
  deps: Pick<Deps, 'sql'>,
  input: {
    provider: string;
    operation: RefundOperation;
    result: RefundResult;
    attempt?: number;
  },
): Promise<RefundSettlement | null> {
  const expected = { ...input.operation };
  const result = { ...input.result };
  demand(
    result.provider_refund_id && ['pending', 'succeeded', 'failed'].includes(result.status),
    expected.refund_id,
  );
  return deps.sql.begin(async (tx): Promise<RefundSettlement | null> => {
    // Consistent lock order with refund preparation and cancellation: order, then refund.
    const [order] = await tx<
      {
        id: string;
        store_id: string;
        currency: string;
        total_amount: number;
        amount_paid: number;
        amount_refunded: number;
      }[]
    >`
      select id, store_id, currency::text, total_amount, amount_paid, amount_refunded
        from sellbase.orders
       where id = ${expected.order_id} and store_id = ${expected.store_id} for update`;
    const [row] = await tx<RefundRow[]>`
      select r.* from sellbase.refunds r
       where r.id = ${expected.refund_id} and r.store_id = ${expected.store_id}
         and r.reconciliation_version = 1 for update`;
    demand(order && row && sameOperation(row, expected, input.provider), expected.refund_id);
    demand(!row.provider_refund_id || row.provider_refund_id === result.provider_refund_id, row.id);

    // Never let an older response regress a terminal outcome or apply its effects twice.
    if (row.status !== 'pending') {
      demand(row.provider_refund_id, row.id);
      return {
        status: row.status,
        amount: row.amount,
        provider_refund_id: row.provider_refund_id,
        applied: false,
      };
    }
    if (
      input.attempt !== undefined &&
      (row.reconcile_attempts !== input.attempt || row.reconcile_locked_at === null)
    )
      return null;

    const [payment] = await tx<
      {
        store_id: string;
        order_id: string;
        provider: string;
        provider_payment_id: string;
        currency: string;
        amount: number;
        status: string;
      }[]
    >`
      select store_id, order_id, provider, provider_payment_id, currency::text, amount, status
        from sellbase.payments where id = ${row.payment_id}`;
    demand(
      payment &&
        payment.store_id === row.store_id &&
        payment.order_id === row.order_id &&
        payment.provider === row.provider &&
        payment.provider_payment_id === row.provider_payment_id &&
        payment.currency === row.currency &&
        order.currency === row.currency &&
        payment.status === 'succeeded',
      row.id,
    );

    if (result.status === 'pending') {
      const delay = retryDelay(row.reconcile_attempts);
      if (input.attempt !== undefined) {
        await tx`
          update sellbase.refunds
             set provider_refund_id = ${result.provider_refund_id},
                 reconcile_locked_at = null, reconcile_checked_at = now(),
                 reconcile_next_attempt_at = now() + (${delay}::text || ' milliseconds')::interval,
                 reconcile_last_error = 'The provider has not confirmed a terminal refund outcome.'
           where id = ${row.id}`;
      } else {
        // A late original pending response must not clear another worker's active lease.
        await tx`
          update sellbase.refunds
             set provider_refund_id = ${result.provider_refund_id},
                 reconcile_checked_at = now(),
                 reconcile_next_attempt_at = case when reconcile_locked_at is null
                   then now() + (${delay}::text || ' milliseconds')::interval
                   else reconcile_next_attempt_at end,
                 reconcile_last_error = 'The provider has not confirmed a terminal refund outcome.'
           where id = ${row.id}`;
      }
      return {
        status: 'pending',
        amount: row.amount,
        provider_refund_id: result.provider_refund_id,
        applied: false,
      };
    }

    if (result.status === 'succeeded') {
      const [used] = await tx<{ amount: number }[]>`
        select coalesce(sum(amount), 0)::bigint as amount from sellbase.refunds
         where payment_id = ${row.payment_id} and status = 'succeeded' and id <> ${row.id}`;
      demand(used, row.id);
      demand(
        Number.isSafeInteger(order.amount_refunded + row.amount) &&
          order.amount_refunded + row.amount <= order.amount_paid &&
          Number.isSafeInteger(used.amount + row.amount) &&
          used.amount + row.amount <= payment.amount,
        row.id,
      );
    }

    await tx`
      update sellbase.refunds
         set status = ${result.status}, provider_refund_id = ${result.provider_refund_id},
             reconcile_locked_at = null, reconcile_checked_at = now(), reconcile_last_error = null
       where id = ${row.id}`;
    if (result.status === 'succeeded') {
      const refunded = order.amount_refunded + row.amount;
      await tx`
        update sellbase.orders set amount_refunded = ${refunded},
          payment_status = ${derivePaymentStatus({
            total_amount: order.total_amount,
            amount_paid: order.amount_paid,
            amount_refunded: refunded,
          })}
         where id = ${order.id}`;
      const data = { amount: row.amount, refund_id: row.id, reason: row.reason };
      await tx`
        insert into sellbase.order_events
          (store_id, order_id, type, message, data, actor_type, actor_id)
        values (${row.store_id}, ${row.order_id}, 'refund.created',
          ${`Refunded ${formatMoney(row.amount, row.currency)}: ${row.reason}`},
          ${tx.json(data)}, ${row.actor_type}, ${row.created_by})`;
      await tx`
        insert into sellbase.audit_log
          (store_id, actor_type, actor_id, action, entity, entity_id, diff)
        values (${row.store_id}, ${row.actor_type}, ${row.created_by}, 'refund.created',
          'order', ${row.order_id}, ${tx.json(data)})`;
      await tx`select sellbase.emit_event(${row.store_id}, 'refund.created', 'order',
        ${row.order_id}, ${tx.json({ amount: row.amount, notify: row.notify_customer })})`;
    }
    return {
      status: result.status,
      amount: row.amount,
      provider_refund_id: result.provider_refund_id,
      applied: true,
    };
  });
}

async function deferRefund(deps: Pick<Deps, 'sql'>, row: RefundRow): Promise<boolean> {
  const delay = retryDelay(row.reconcile_attempts);
  const updated = await deps.sql`
    update sellbase.refunds
       set reconcile_locked_at = null, reconcile_checked_at = now(),
           reconcile_next_attempt_at = now() + (${delay}::text || ' milliseconds')::interval,
           reconcile_last_error = 'The refund outcome could not be verified. Its pending claim remains protected.'
     where id = ${row.id} and store_id = ${row.store_id}
       and reconciliation_version = 1 and status = 'pending'
       and reconcile_attempts = ${row.reconcile_attempts} and reconcile_locked_at is not null
     returning id`;
  return updated.length === 1;
}

/** Read-only provider recovery: never issue another refund POST. */
export async function reconcileRefunds(
  deps: Deps,
  options: { limit?: number; storeId?: string } = {},
) {
  const { sql } = deps;
  const requested = options.limit ?? 5;
  const limit = Number.isFinite(requested) ? Math.max(0, Math.min(5, Math.trunc(requested))) : 5;
  const summary = { resolved: 0, pending: 0, skipped: 0 };
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), 10_000);
  try {
    const candidates = await sql<{ id: string; store_id: string }[]>`
      select id, store_id from sellbase.refunds
       where reconciliation_version = 1 and status = 'pending'
         and (
           reconcile_next_attempt_at <= now()
           or (reconcile_attempts = 0 and reconcile_next_attempt_at <= created_at)
         )
         and (reconcile_locked_at is null or reconcile_locked_at < now() - interval '5 minutes')
         ${options.storeId ? sql`and store_id = ${options.storeId}` : sql``}
       order by reconcile_next_attempt_at, created_at, id limit ${limit}`;
    for (const candidate of candidates) {
      if (budget.signal.aborted) break;
      // One short atomic statement; no SQL transaction is held over provider I/O.
      const [claimed] = await sql<RefundRow[]>`
        update sellbase.refunds r
           set reconcile_locked_at = now(), reconcile_attempts = reconcile_attempts + 1
         where r.id = ${candidate.id} and r.store_id = ${candidate.store_id}
           and r.reconciliation_version = 1 and r.status = 'pending'
           and (
             r.reconcile_next_attempt_at <= now()
             or (r.reconcile_attempts = 0 and r.reconcile_next_attempt_at <= r.created_at)
           )
           and (r.reconcile_locked_at is null or r.reconcile_locked_at < now() - interval '5 minutes')
         returning r.*`;
      if (!claimed) {
        summary.skipped++;
        continue;
      }
      try {
        budget.signal.throwIfAborted();
        const adapter = await deps.payments(claimed.store_id);
        const lookup = adapter?.lookupRefund;
        if (!adapter || adapter.id !== claimed.provider || !lookup) {
          throw new Error('The connected adapter cannot verify this refund.');
        }
        budget.signal.throwIfAborted();
        const operation = operationOf(claimed);
        const result = await providerDeadline(
          (signal) =>
            lookup.call(adapter, {
              ...operation,
              provider_refund_id: claimed.provider_refund_id,
              signal,
            }),
          budget.signal,
        );
        budget.signal.throwIfAborted();
        if (result === null) {
          if (await deferRefund(deps, claimed)) summary.pending++;
          else summary.skipped++;
          continue;
        }
        const settled = await settleRefund(deps, {
          provider: claimed.provider,
          operation,
          result,
          attempt: claimed.reconcile_attempts,
        });
        if (settled?.status === 'pending') summary.pending++;
        else if (settled?.applied) summary.resolved++;
        else summary.skipped++;
      } catch {
        // No provider error bodies or credentials enter durable diagnostics.
        if (await deferRefund(deps, claimed)) summary.pending++;
        else summary.skipped++;
      }
    }
    return summary;
  } finally {
    clearTimeout(timer);
  }
}
