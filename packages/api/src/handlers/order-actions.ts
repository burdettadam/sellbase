import {
  formatMoney,
  routes,
  sellbaseError,
  type RefundOperation,
  type RefundResult,
} from '@sellbase/core';
import type { Hono } from 'hono';
import type { Sql, TransactionSql } from 'postgres';
import { actorRef, authorize, sha256Hex, type Actor } from '../auth.js';
import type { Deps } from '../deps.js';
import { notFound } from '../errors.js';
import { refreshOrderStatus } from '../fulfillment.js';
import { register, type AppOptions, type RequestIdentity } from '../http.js';
import { kickJobs } from '../jobs.js';
import { loadOrderDetail } from './orders.js';
import { refundProviderContext, settleRefund } from '../refund-reconciliation.js';

interface OrderRow {
  id: string;
  store_id: string;
  number: number;
  status: string;
  currency: string;
  amount_paid: number;
  amount_refunded: number;
  total_amount: number;
}

async function lockOrder(tx: TransactionSql, storeId: string, id: string): Promise<OrderRow> {
  const [order] = await tx<OrderRow[]>`
    select id, store_id, number, status, currency::text as currency, amount_paid, amount_refunded, total_amount
      from sellbase.orders where id = ${id} and store_id = ${storeId} for update`;
  if (!order) throw notFound('Order', id, 'Search orders with GET /orders.');
  return order;
}

function assertCancellable(order: Pick<OrderRow, 'status' | 'number'>) {
  if (order.status !== 'open' && order.status !== 'pending_payment') {
    throw sellbaseError(
      'INVALID_TRANSITION',
      `Order #${order.number} is ${order.status} and cannot be cancelled.`,
      order.status === 'completed'
        ? 'Refund it instead (order_refund).'
        : 'It is already cancelled.',
    );
  }
}

async function timeline(
  tx: TransactionSql,
  order: OrderRow,
  actor: Actor | null,
  type: string,
  message: string,
  data: object = {},
) {
  const { actor_type, actor_id } = actorRef(actor);
  await tx`
    insert into sellbase.order_events (store_id, order_id, type, message, data, actor_type, actor_id)
    values (${order.store_id}, ${order.id}, ${type}, ${message}, ${tx.json(data as never)}, ${actor_type}, ${actor_id})`;
  await tx`
    insert into sellbase.audit_log (store_id, actor_type, actor_id, action, entity, entity_id, diff)
    values (${order.store_id}, ${actor_type}, ${actor_id}, ${type}, 'order', ${order.id}, ${tx.json(data as never)})`;
}

interface RefundRequest {
  keyHash: string;
  bodyHash: string;
}

async function refundRequest(identity: RequestIdentity | undefined): Promise<RefundRequest | null> {
  if (!identity) return null;
  return {
    keyHash: await sha256Hex(JSON.stringify([identity.scope, identity.key])),
    bodyHash: identity.requestHash,
  };
}

/** Read the durable operation, independently of the HTTP response cache. */
async function replayRefund(
  sql: Sql | TransactionSql,
  storeId: string,
  orderId: string,
  request: RefundRequest | null,
): Promise<number | undefined> {
  if (!request) return undefined;
  const [bound] = await sql<
    { id: string; amount: number; status: string; request_body_hash: string }[]
  >`
    select r.id, r.amount, r.status, r.request_body_hash
      from sellbase.refunds r join sellbase.payments p on p.id = r.payment_id
     where r.store_id = ${storeId} and p.order_id = ${orderId}
       and r.request_key_hash = ${request.keyHash}`;
  if (!bound) return undefined;
  if (bound.request_body_hash !== request.bodyHash) {
    throw sellbaseError(
      'IDEMPOTENCY_CONFLICT',
      'This Idempotency-Key was already used with a different request.',
      'Generate a new Idempotency-Key for a different request.',
    );
  }
  if (bound.status === 'succeeded') return bound.amount;
  if (bound.status === 'failed') {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'The payment provider rejected the refund.',
      'Check the payment in the provider dashboard before trying again.',
      { refund_id: bound.id },
    );
  }
  throw sellbaseError(
    'INVALID_TRANSITION',
    'This refund is pending or its provider outcome is unconfirmed.',
    'Reconcile this refund with the payment provider before requesting another refund.',
    { refund_id: bound.id },
  );
}

/**
 * Reserve one refund attempt before contacting the provider. An uncertain result
 * stays pending and blocks another attempt until it is reconciled; an exception is
 * not evidence that the provider did not move money.
 */
export async function refundOrder(
  deps: Deps,
  storeId: string,
  orderId: string,
  actor: Actor | null,
  amount: number | undefined,
  reason: string,
  notify: boolean,
  identity?: RequestIdentity,
) {
  const { sql } = deps;
  const request = await refundRequest(identity);
  const replayed = await replayRefund(sql, storeId, orderId, request);
  if (replayed !== undefined) return replayed;
  const payments = await deps.payments(storeId);
  if (!payments) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'No payment provider is connected.',
      'Connect Stripe before refunding: POST /integrations/stripe/connect.',
    );
  }
  const provider = payments.id;
  // Outside SQL; the same immutable adapter instance issues the original POST.
  const context = await refundProviderContext(payments);
  const prepared = await sql.begin(async (tx) => {
    const order = await lockOrder(tx, storeId, orderId);
    const replayed = await replayRefund(tx, storeId, orderId, request);
    if (replayed !== undefined) return { kind: 'replayed' as const, value: replayed };
    const [pending] = await tx<{ id: string }[]>`
      select r.id from sellbase.refunds r
        join sellbase.payments p on p.id = r.payment_id
       where p.order_id = ${order.id} and r.status = 'pending' limit 1`;
    if (pending) {
      throw sellbaseError(
        'INVALID_TRANSITION',
        `Order #${order.number} already has a pending or unconfirmed refund.`,
        'Reconcile that refund with the payment provider before requesting another refund.',
        { refund_id: pending.id },
      );
    }
    const refundable = order.amount_paid - order.amount_refunded;
    const value = amount ?? refundable;
    if (refundable <= 0) {
      throw sellbaseError(
        'VALIDATION_ERROR',
        `Order #${order.number} has nothing left to refund.`,
        'Check the order payments and refunds with order_get.',
      );
    }
    if (value > refundable) {
      throw sellbaseError(
        'VALIDATION_ERROR',
        `Only ${formatMoney(refundable, order.currency)} can still be refunded on order #${order.number}.`,
        `Send amount ≤ ${refundable} (minor units) or omit it to refund everything left.`,
        { refundable },
      );
    }
    const [payment] = await tx<
      {
        id: string;
        provider: string;
        provider_payment_id: string;
        currency: string;
        refundable: number;
      }[]
    >`
      select p.id, p.provider, p.provider_payment_id, p.currency::text as currency,
             greatest(p.amount - coalesce(sum(r.amount), 0), 0)::bigint as refundable
        from sellbase.payments p
        left join sellbase.refunds r on r.payment_id = p.id and r.status = 'succeeded'
       where p.order_id = ${order.id} and p.store_id = ${storeId}
         and p.provider = ${provider} and p.status = 'succeeded'
         and p.provider_payment_id is not null
       group by p.id, p.provider_payment_id, p.amount
       order by refundable desc, p.id limit 1`;
    if (!payment) {
      throw sellbaseError(
        'VALIDATION_ERROR',
        'This order has no provider payment to refund.',
        'Refund it outside Sellbase and add a note.',
      );
    }
    if (payment.provider !== provider || payment.currency !== order.currency) {
      throw sellbaseError(
        'VALIDATION_ERROR',
        'The payment does not match this refund provider and currency.',
        'Reconcile the order payment before requesting a refund.',
      );
    }
    if (value > payment.refundable) {
      throw sellbaseError(
        'VALIDATION_ERROR',
        `Only ${formatMoney(payment.refundable, order.currency)} can be refunded from a single payment on this order.`,
        payment.refundable > 0
          ? `Send amount ≤ ${payment.refundable} (minor units) using separate confirmed requests; automatic refunds across multiple payments are not supported.`
          : 'No provider payment has recorded refundable capacity. Reconcile the remaining payments before requesting another refund.',
        { requested_amount: value, refundable, max_payment_refundable: payment.refundable },
      );
    }
    const refundId = crypto.randomUUID();
    const { actor_type, actor_id } = actorRef(actor);
    const operation: RefundOperation = {
      refund_id: refundId,
      store_id: storeId,
      order_id: orderId,
      provider_payment_id: payment.provider_payment_id,
      amount: value,
      currency: order.currency,
      ...context,
    };
    await tx`
      insert into sellbase.refunds
        (id, store_id, payment_id, amount, reason, status, created_by,
         request_key_hash, request_body_hash, reconciliation_version,
         provider, provider_account_id, provider_mode, provider_payment_id,
         currency, order_id, notify_customer, actor_type)
      values
        (${refundId}, ${storeId}, ${payment.id}, ${value}, ${reason}, 'pending', ${actor_id},
         ${request?.keyHash ?? null}, ${request?.bodyHash ?? null}, 1,
         ${provider}, ${context.provider_account_id}, ${context.provider_mode},
         ${payment.provider_payment_id}, ${order.currency}, ${orderId}, ${notify}, ${actor_type})`;
    return { kind: 'new' as const, operation };
  });
  if (prepared.kind === 'replayed') return prepared.value;
  let result: RefundResult;
  try {
    result = await payments.refund({
      provider_payment_id: prepared.operation.provider_payment_id,
      amount: prepared.operation.amount,
      reason,
      idempotency_key: `refund-${prepared.operation.refund_id}`,
      operation: prepared.operation,
      refund_id: prepared.operation.refund_id,
      store_id: storeId,
      notify_customer: notify,
    });
  } catch {
    throw sellbaseError(
      'INTERNAL_ERROR',
      'The refund outcome could not be confirmed.',
      'Reconcile this refund with the payment provider before requesting another refund.',
      { refund_id: prepared.operation.refund_id },
    );
  }
  const settled = await settleRefund(deps, { provider, operation: prepared.operation, result });
  if (!settled) {
    throw sellbaseError(
      'INTERNAL_ERROR',
      'The refund outcome could not be confirmed.',
      'Keep the original refund claim and retry its recovery.',
      { refund_id: prepared.operation.refund_id },
    );
  }
  if (settled.status === 'failed') {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'The payment provider rejected the refund.',
      'Check the payment in the provider dashboard before trying again.',
      { refund_id: prepared.operation.refund_id },
    );
  }
  if (settled.status === 'pending') {
    throw sellbaseError(
      'INVALID_TRANSITION',
      'The payment provider is still processing this refund.',
      'Reconcile this refund with the payment provider before requesting another refund.',
      { refund_id: prepared.operation.refund_id },
    );
  }
  return settled.amount;
}

/**
 * Stripe payment link for what is still owed on an order: the balance of a deposit order,
 * or the whole total of a manual order waiting for payment.
 */
export async function createPaymentLink(
  deps: Deps,
  storeId: string,
  actor: Actor | null,
  orderId: string,
  body: {
    amount?: number | undefined;
    success_url?: string | undefined;
    cancel_url?: string | undefined;
  },
) {
  const { sql } = deps;
  const [order] = await sql<
    {
      id: string;
      number: number;
      status: string;
      currency: string;
      balance: number;
      settings: { site_url?: string };
    }[]
  >`
    select o.id, o.number, o.status, o.currency::text as currency, o.total_amount - o.amount_paid as balance, s.settings
      from sellbase.orders o join sellbase.stores s on s.id = o.store_id where o.id = ${orderId} and o.store_id = ${storeId}`;
  if (!order) throw notFound('Order', orderId, 'Search orders with GET /orders.');
  if (order.status === 'cancelled')
    throw sellbaseError(
      'INVALID_TRANSITION',
      `Order #${order.number} is cancelled.`,
      'Payment links are only for orders that are not cancelled.',
    );
  if (order.balance <= 0)
    throw sellbaseError(
      'VALIDATION_ERROR',
      `Order #${order.number} is already paid.`,
      'Nothing is owed on this order.',
    );
  const value = body.amount ?? order.balance;
  if (value > order.balance) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      `Only ${formatMoney(order.balance, order.currency)} is owed.`,
      `Send amount ≤ ${order.balance} or omit it.`,
      { balance: order.balance },
    );
  }
  const success = body.success_url ?? order.settings.site_url;
  if (!success) {
    throw sellbaseError(
      'VALIDATION_ERROR',
      'Where should the customer land after paying?',
      'Send success_url, or set settings.site_url on the store (PATCH /store).',
    );
  }
  const payments = await deps.payments(storeId);
  if (!payments)
    throw sellbaseError(
      'VALIDATION_ERROR',
      'No payment provider is connected.',
      'Connect Stripe: POST /integrations/stripe/connect.',
    );
  const [customer] = await sql<
    { email: string }[]
  >`select email::text from sellbase.orders where id = ${order.id}`;
  const expiresAt = new Date(deps.now().getTime() + 23 * 3_600_000);
  const link = await payments.createCheckout({
    checkout_session_id: null,
    order_id: order.id,
    store_id: storeId,
    currency: order.currency,
    amount_total: value,
    email: customer?.email ?? '',
    lines: [
      {
        title:
          order.status === 'pending_payment'
            ? `Pedido #${order.number}`
            : `Saldo del pedido #${order.number}`,
        quantity: 1,
        total_amount: value,
      },
    ],
    shipping_amount: 0,
    success_url: success,
    cancel_url: body.cancel_url ?? success,
    expires_at: expiresAt,
    idempotency_key: crypto.randomUUID(),
  });
  if (link.mode !== 'redirect') throw new Error('balance links need a redirect checkout');
  await sql.begin(async (tx) => {
    const locked = await lockOrder(tx, storeId, order.id);
    // The URL is exposed only after its immutable expectation and timeline commit.
    // A duplicate provider session must never overwrite another issued link.
    const binding = await tx`
      insert into sellbase.order_payment_links
        (provider, provider_session_id, store_id, order_id, expected_amount, currency, expires_at)
      values
        (${payments.id}, ${link.provider_session_id}, ${locked.store_id}, ${locked.id},
         ${value}, ${order.currency}, ${expiresAt})
      on conflict (provider, provider_session_id) do nothing returning provider_session_id`;
    if (binding.length === 0) {
      throw sellbaseError(
        'VALIDATION_ERROR',
        'The provider returned a session already bound to an issued payment link.',
        'Reconcile the original provider session before creating another link; do not overwrite its binding.',
      );
    }
    await timeline(
      tx,
      locked,
      actor,
      'payment_link.created',
      `Payment link for ${formatMoney(value, order.currency)} created.`,
      { amount: value },
    );
  });
  return {
    url: link.url,
    amount: value,
    currency: order.currency,
    expires_at: expiresAt.toISOString(),
  };
}

export function registerOrderActions(app: Hono, deps: Deps, options: AppOptions) {
  const { sql } = deps;

  register(app, deps, options, routes.orderFulfill, async ({ storeId, actor, params, body }) => {
    await sql.begin(async (tx) => {
      const order = await lockOrder(tx, storeId, params.id);
      if (order.status !== 'open') {
        throw sellbaseError(
          'INVALID_TRANSITION',
          `Order #${order.number} is ${order.status}; only open orders can be fulfilled.`,
          'Check the order status with order_get.',
        );
      }
      const pending = await tx<{ id: string; title: string; remaining: number }[]>`
        select id, title, quantity - fulfilled_quantity as remaining from sellbase.order_items
         where order_id = ${order.id} and fulfillment_type = 'shipment' and fulfilled_quantity < quantity for update`;
      const byId = new Map(pending.map((i) => [i.id, i]));
      const items =
        body.items ?? pending.map((i) => ({ order_item_id: i.id, quantity: i.remaining }));
      if (items.length === 0) {
        throw sellbaseError(
          'VALIDATION_ERROR',
          `Order #${order.number} has nothing left to ship.`,
          'Digital items are delivered automatically; check order_get.',
        );
      }
      for (const item of items) {
        const line = byId.get(item.order_item_id);
        if (!line)
          throw sellbaseError(
            'VALIDATION_ERROR',
            `Item ${item.order_item_id} is not a pending shipment of this order.`,
            'Use item ids from order_get with fulfillment_type "shipment".',
          );
        if (item.quantity > line.remaining)
          throw sellbaseError(
            'VALIDATION_ERROR',
            `Only ${line.remaining} of "${line.title}" are left to ship.`,
            `Send quantity ≤ ${line.remaining}.`,
          );
      }
      const [fulfillment] = await tx<{ id: string }[]>`
        insert into sellbase.fulfillments (store_id, order_id, type, status, items)
        values (${storeId}, ${order.id}, 'shipment', 'fulfilled', ${tx.json(items as never)}) returning id`;
      await tx`
        insert into sellbase.shipments (store_id, fulfillment_id, carrier, tracking_number, tracking_url, status)
        values (${storeId}, ${fulfillment?.id ?? null}, ${body.carrier ?? null}, ${body.tracking_number ?? null}, ${body.tracking_url ?? null}, 'in_transit')`;
      for (const item of items) {
        await tx`update sellbase.order_items set fulfilled_quantity = fulfilled_quantity + ${item.quantity} where id = ${item.order_item_id}`;
      }
      await refreshOrderStatus(tx, order.id);
      await timeline(
        tx,
        order,
        actor,
        'fulfillment.created',
        `Shipped ${items.reduce((n, i) => n + i.quantity, 0)} item(s)${body.carrier ? ` with ${body.carrier}` : ''}${body.tracking_number ? ` (${body.tracking_number})` : ''}.`,
        {
          fulfillment_id: fulfillment?.id,
          carrier: body.carrier ?? null,
          tracking_number: body.tracking_number ?? null,
          quantity: items.reduce((n, i) => n + i.quantity, 0),
        },
      );
      await tx`select sellbase.emit_event(${storeId}, 'fulfillment.shipped', 'order', ${order.id}, ${tx.json({ fulfillment_id: fulfillment?.id, notify: body.notify_customer } as never)})`;
    });
    kickJobs(deps);
    return loadOrderDetail(sql, storeId, params.id);
  });

  register(
    app,
    deps,
    options,
    routes.orderRefund,
    async ({ storeId, actor, params, body, requestIdentity }) => {
      await refundOrder(
        deps,
        storeId,
        params.id,
        actor,
        body.amount,
        body.reason,
        body.notify_customer,
        requestIdentity,
      );
      kickJobs(deps);
      return loadOrderDetail(sql, storeId, params.id);
    },
    async ({ storeId, params, requestIdentity }) => {
      // Recovery may observe an active owner. Read the bound result only: do not
      // create a claim or call the provider when the HTTP response is incomplete.
      const amount = await replayRefund(
        sql,
        storeId,
        params.id,
        await refundRequest(requestIdentity),
      );
      if (amount === undefined) {
        throw sellbaseError(
          'IDEMPOTENCY_CONFLICT',
          'A request with this Idempotency-Key is still in progress.',
          'Wait a moment and retry with the same key to get its result.',
        );
      }
      return loadOrderDetail(sql, storeId, params.id);
    },
  );

  register(
    app,
    deps,
    options,
    routes.orderCancel,
    async ({ storeId, actor, params, body, requestIdentity }) => {
      const [current] = await sql<{ status: string; number: number; refundable: number }[]>`
      select status, number, amount_paid - amount_refunded as refundable from sellbase.orders where id = ${params.id} and store_id = ${storeId}`;
      if (!current) throw notFound('Order', params.id, 'Search orders with GET /orders.');
      // Consult the bound outcome even when the first attempt already refunded the
      // entire balance or this retry changed its cancellation options.
      const recovered = await replayRefund(
        sql,
        storeId,
        params.id,
        await refundRequest(requestIdentity),
      );
      assertCancellable(current);
      let refunded = recovered ?? 0;
      if (recovered === undefined && body.refund && current.refundable > 0) {
        authorize(actor, { kind: 'staff', scope: 'refunds:write' });
        refunded = await refundOrder(
          deps,
          storeId,
          params.id,
          actor,
          undefined,
          `Cancelled: ${body.reason}`,
          false,
          requestIdentity,
        );
      }
      await sql.begin(async (tx) => {
        const order = await lockOrder(tx, storeId, params.id);
        // Another request may have cancelled the order after the early status check.
        assertCancellable(order);
        if (body.restock) {
          const lines = await tx<{ variant_id: string; remaining: number }[]>`
          select variant_id, quantity - fulfilled_quantity as remaining from sellbase.order_items
           where order_id = ${order.id} and variant_id is not null and quantity > fulfilled_quantity`;
          const { actor_type, actor_id } = actorRef(actor);
          for (const line of lines) {
            const [tracked] =
              await tx`select 1 from sellbase.inventory_levels where variant_id = ${line.variant_id}`;
            if (tracked)
              await tx`select sellbase.adjust_inventory(${line.variant_id}, ${line.remaining}, 'order_cancelled', ${actor_type}, ${actor_id})`;
          }
        }
        await tx`update sellbase.digital_grants set expires_at = least(expires_at, now()) where order_id = ${order.id}`;
        await tx`update sellbase.orders set status = 'cancelled', cancelled_at = now(), cancel_reason = ${body.reason} where id = ${order.id}`;
        await timeline(
          tx,
          order,
          actor,
          'order.cancelled',
          `Cancelled: ${body.reason}${refunded ? ` (refunded ${formatMoney(refunded, order.currency)})` : ''}.`,
          { restock: body.restock, refunded, reason: body.reason },
        );
        await tx`select sellbase.emit_event(${storeId}, 'order.cancelled', 'order', ${order.id}, ${tx.json({ notify: body.notify_customer, refunded_amount: refunded } as never)})`;
      });
      kickJobs(deps);
      return loadOrderDetail(sql, storeId, params.id);
    },
  );

  register(app, deps, options, routes.orderPaymentLink, ({ storeId, actor, params, body }) =>
    createPaymentLink(deps, storeId, actor, params.id, body),
  );

  register(app, deps, options, routes.orderNote, async ({ storeId, actor, params, body }) => {
    await sql.begin(async (tx) => {
      const order = await lockOrder(tx, storeId, params.id);
      await tx`update sellbase.orders set notes = concat_ws(E'\\n', notes, ${body.note}::text) where id = ${order.id}`;
      await timeline(tx, order, actor, 'note', body.note);
    });
    return loadOrderDetail(sql, storeId, params.id);
  });

  register(app, deps, options, routes.orderNotify, async ({ storeId, actor, params, body }) => {
    const email = await sql.begin(async (tx) => {
      const order = await lockOrder(tx, storeId, params.id);
      const [row] = await tx<
        { email: string }[]
      >`select email::text from sellbase.orders where id = ${order.id}`;
      await timeline(tx, order, actor, 'notification.requested', `Resend ${body.template}.`, {
        template: body.template,
      });
      await tx`select sellbase.emit_event(${storeId}, 'notification.requested', 'order', ${order.id}, ${tx.json({ template: body.template } as never)})`;
      return row?.email ?? '';
    });
    kickJobs(deps);
    return { queued: true, to: email };
  });
}
