import { reconcileRefunds } from '../src/refund-reconciliation.js';
import {
  API_TOKEN_AUTH_SCHEME,
  DEFAULT_AGENT_SCOPES,
  sellbaseError,
  type RefundResult,
} from '@sellbase/core';
import type { TransactionSql } from 'postgres';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApiApp, runJobs } from '../src/index.js';
import { createTestStore, sendWebhook, sql } from './helpers.js';

async function paidOrder() {
  const store = await createTestStore();
  const token = await store.token([...DEFAULT_AGENT_SCOPES, 'refunds:write']);
  const product = await store.request('POST', '/products', {
    token,
    body: {
      type: 'physical',
      title: 'Refund fixture',
      status: 'active',
      variants: [{ price_amount: 10000, inventory: { on_hand: 1 } }],
    },
  });
  expect(product.status).toBe(200);
  const variantId = product.body.variants[0].id as string;
  const cart = await store.request('POST', '/storefront/carts', { body: {} });
  await store.request('POST', `/storefront/carts/${cart.body.token}/items`, {
    body: { variant_id: variantId, quantity: 1 },
  });
  const checkout = await store.request('POST', '/storefront/checkout', {
    body: {
      cart_token: cart.body.token,
      email: 'buyer@test.dev',
      shipping_rate_id: 'manual:flat',
      shipping_address: { line1: 'A', city: 'B', postal_code: '1', country: 'MX' },
      success_url: 'https://shop.test/thanks',
      cancel_url: 'https://shop.test/cart',
    },
  });
  expect(checkout.status).toBe(200);
  const amount = store.payments.created.at(-1)?.amount_total;
  const eventId = `evt_${crypto.randomUUID()}`;
  expect(
    (
      await sendWebhook(store, {
        id: eventId,
        data: {
          type: 'checkout.paid',
          provider_event_id: eventId,
          checkout_session_id: checkout.body.checkout_session_id,
          provider_payment_id: `pi_${crypto.randomUUID()}`,
          method: 'card',
          amount,
          currency: 'MXN',
          raw: {},
        },
      })
    ).status,
  ).toBe(200);
  const [order] = await sql<{ id: string }[]>`
    select id from sellbase.orders where checkout_session_id = ${checkout.body.checkout_session_id}`;
  if (!order) throw new Error('Expected a paid order');
  const id = order.id;
  const refund = (key = crypto.randomUUID()) =>
    store.request('POST', `/orders/${id}/refunds`, {
      token,
      headers: { 'idempotency-key': key },
      body: { amount: 5000, reason: 'Customer return', confirm: true },
    });
  const detail = async () => (await store.request('GET', `/orders/${id}`, { token })).body;
  const refundEvents = () => sql`
    select id from sellbase.events where entity_id = ${id} and type = 'refund.created'`;
  return { store, token, id, variantId, refund, detail, refundEvents };
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sql.end();
});

describe('provider refund outcomes', () => {
  it('keeps a pending provider refund out of totals and notifications, and blocks another attempt', async () => {
    const fixture = await paidOrder();
    const provider = vi.spyOn(fixture.store.payments.adapter, 'refund').mockResolvedValue({
      provider_refund_id: 're_pending',
      status: 'pending',
    });
    const result = await fixture.refund();
    expect(result.status).toBe(409);
    expect(result.body.error.message).toContain('still processing');
    expect(result.body.error.hint).toContain('Reconcile');
    expect(await fixture.detail()).toMatchObject({
      amount_refunded: 0,
      payment_status: 'paid',
      refunds: [{ amount: 5000, status: 'pending' }],
    });
    expect((await fixture.refund()).status).toBe(409);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await fixture.refundEvents()).toHaveLength(0);
    await runJobs(fixture.store.deps, { storeId: fixture.store.storeId });
    expect(fixture.store.emails.some((mail) => mail.subject.includes('Reembolso'))).toBe(false);
  });

  it.each([
    new Error('Provider timeout containing sk_test_private and buyer@example.test'),
    sellbaseError('VALIDATION_ERROR', 'Provider body sk_test_private', 'buyer@example.test'),
  ])('keeps an ambiguous exception pending and sanitizes its response %#', async (error) => {
    const fixture = await paidOrder();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const provider = vi.spyOn(fixture.store.payments.adapter, 'refund').mockRejectedValue(error);
    const key = crypto.randomUUID();
    const result = await fixture.refund(key);
    expect(result.status).toBe(500);
    expect(result.body.error.message).toBe('The refund outcome could not be confirmed.');
    expect(JSON.stringify(result.body)).not.toMatch(/sk_test_private|buyer@example\.test/);
    expect(logged).not.toHaveBeenCalled();
    expect(await fixture.detail()).toMatchObject({
      amount_refunded: 0,
      payment_status: 'paid',
      refunds: [{ amount: 5000, status: 'pending' }],
    });
    // The HTTP idempotency wrapper removes failed requests. The durable refund row
    // must still prevent this retry from creating a new provider idempotency key.
    expect((await fixture.refund(key)).status).toBe(409);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await fixture.refundEvents()).toHaveLength(0);
  });

  it('commits a provider-declared failure before returning an error, allowing a new attempt', async () => {
    const fixture = await paidOrder();
    const provider = vi
      .spyOn(fixture.store.payments.adapter, 'refund')
      .mockResolvedValueOnce({ provider_refund_id: 're_failed', status: 'failed' })
      .mockResolvedValueOnce({ provider_refund_id: 're_succeeded', status: 'succeeded' });
    expect((await fixture.refund()).status).toBe(400);
    const failed = await fixture.detail();
    expect(failed).toMatchObject({
      amount_refunded: 0,
      refunds: [{ status: 'failed' }],
    });
    const [record] = await sql`
      select provider_refund_id from sellbase.refunds where id = ${failed.refunds[0].id}`;
    expect(record?.provider_refund_id).toBe('re_failed');
    expect(await fixture.refundEvents()).toHaveLength(0);
    const retry = await fixture.refund();
    expect(retry.status).toBe(200);
    expect(retry.body.amount_refunded).toBe(5000);
    expect(retry.body.refunds.map((refund: { status: string }) => refund.status).sort()).toEqual([
      'failed',
      'succeeded',
    ]);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(provider.mock.calls[0]?.[0].idempotency_key).not.toBe(
      provider.mock.calls[1]?.[0].idempotency_key,
    );
    expect(await fixture.refundEvents()).toHaveLength(1);
  });

  it('serializes competing refund attempts while the provider request is in flight', async () => {
    const fixture = await paidOrder();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let finish!: (result: RefundResult) => void;
    const providerResult = new Promise<RefundResult>((resolve) => {
      finish = resolve;
    });
    const provider = vi
      .spyOn(fixture.store.payments.adapter, 'refund')
      .mockImplementationOnce(async () => {
        markStarted();
        return providerResult;
      });
    const first = fixture.refund();
    await started;
    let second;
    try {
      second = await fixture.refund();
    } finally {
      finish({ provider_refund_id: 're_first', status: 'succeeded' });
      await first;
    }
    expect(second?.status).toBe(409);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await fixture.detail()).toMatchObject({ amount_refunded: 5000 });
    expect(await fixture.refundEvents()).toHaveLength(1);
  });

  it('does not cancel or restock an order while its requested refund is pending', async () => {
    const fixture = await paidOrder();
    vi.spyOn(fixture.store.payments.adapter, 'refund').mockResolvedValue({
      provider_refund_id: 're_cancel_pending',
      status: 'pending',
    });
    const result = await fixture.store.request('POST', `/orders/${fixture.id}/cancel`, {
      token: fixture.token,
      body: { reason: 'Customer return', refund: true, restock: true, confirm: true },
    });
    expect(result.status).toBe(409);
    expect(await fixture.detail()).toMatchObject({ status: 'open', amount_refunded: 0 });
    const [inventory] = await sql`
      select on_hand, reserved from sellbase.inventory_levels where variant_id = ${fixture.variantId}`;
    expect(inventory).toEqual({ on_hand: 0, reserved: 0 });
    const cancelled = await sql`
      select id from sellbase.events where entity_id = ${fixture.id} and type = 'order.cancelled'`;
    expect(cancelled).toHaveLength(0);
  });
});

describe('refund request recovery after a committed refund', () => {
  it.each(['detail', 'response cache'] as const)(
    'recovers the same refund after a %s failure',
    async (point) => {
      const fixture = await paidOrder();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      let armed = true;
      let hits = 0;
      const failingSql = new Proxy(sql, {
        apply(target, thisArg, args) {
          const query = Array.isArray(args[0]) ? args[0].join(' ').replace(/\s+/g, ' ') : '';
          const fail =
            point === 'detail'
              ? query.includes('from sellbase.order_items i')
              : query.includes('update sellbase.idempotency_keys set response_status');
          if (armed && fail) {
            armed = false;
            hits += 1;
            throw new Error('Injected failure after the refund committed');
          }
          return Reflect.apply(target, thisArg, args) as unknown;
        },
      });
      const api = createApiApp(
        { ...fixture.store.deps, sql: failingSql },
        { validateResponses: true, rateLimitPerMinute: 10_000 },
      );
      const key = crypto.randomUUID();
      const request = async () => {
        const response = await api.request(`/sellbase-api/v1/orders/${fixture.id}/refunds`, {
          method: 'POST',
          headers: {
            authorization: `${API_TOKEN_AUTH_SCHEME} ${fixture.token}`,
            'content-type': 'application/json',
            'idempotency-key': key,
          },
          body: JSON.stringify({
            amount: 5000,
            reason: 'Response recovery test',
            notify_customer: false,
            confirm: true,
          }),
        });
        return { status: response.status, body: await response.json() };
      };
      expect((await request()).status).toBe(500);
      expect(hits).toBe(1);
      expect(fixture.store.payments.refunds).toHaveLength(1);
      const committed = await fixture.detail();
      expect(committed).toMatchObject({
        amount_refunded: 5000,
        payment_status: 'partially_refunded',
        refunds: [{ amount: 5000, status: 'succeeded' }],
      });
      const retry = await request();
      expect.soft(retry.status).toBe(200);
      expect.soft(retry.body).toEqual(committed);
      expect.soft(fixture.store.payments.refunds).toHaveLength(1);
      expect.soft(await fixture.refundEvents()).toHaveLength(1);
      const [effects] = await sql<{ timeline: number; audit: number }[]>`
        select
          (select count(*)::int from sellbase.order_events
            where order_id = ${fixture.id} and type = 'refund.created') as timeline,
          (select count(*)::int from sellbase.audit_log
            where entity_id = ${fixture.id} and entity = 'order'
              and action = 'refund.created') as audit`;
      expect.soft(effects).toEqual({ timeline: 1, audit: 1 });
    },
  );
});

describe('durable refund request identities', () => {
  it('retains the binding after HTTP cache loss and rejects a changed body', async () => {
    const fixture = await paidOrder();
    const key = crypto.randomUUID();
    const first = await fixture.refund(key);
    expect(first.status).toBe(200);
    await sql`delete from sellbase.idempotency_keys
      where key = ${key} and scope like ${`${fixture.store.storeId}:%`}`;
    const changed = await fixture.store.request('POST', `/orders/${fixture.id}/refunds`, {
      token: fixture.token,
      headers: { 'idempotency-key': key },
      body: { amount: 6000, reason: 'Customer return', confirm: true },
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const retry = await fixture.refund(key);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual(first.body);
    expect(fixture.store.payments.refunds).toHaveLength(1);
    expect(await fixture.refundEvents()).toHaveLength(1);
  });

  it('replays a known failure and requires a new key for another provider attempt', async () => {
    const fixture = await paidOrder();
    const provider = vi
      .spyOn(fixture.store.payments.adapter, 'refund')
      .mockResolvedValueOnce({ provider_refund_id: 're_failed_bound', status: 'failed' })
      .mockResolvedValueOnce({ provider_refund_id: 're_success_new', status: 'succeeded' });
    const key = crypto.randomUUID();
    const first = await fixture.refund(key);
    expect(first.status).toBe(400);
    const replay = await fixture.refund(key);
    expect(replay.status).toBe(400);
    expect(replay.body).toEqual(first.body);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await fixture.refundEvents()).toHaveLength(0);
    const newAttempt = await fixture.refund();
    expect(newAttempt.status).toBe(200);
    expect(newAttempt.body.amount_refunded).toBe(5000);
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it.each(['missing', 'throwing'] as const)(
    'recovers a successful refund with %s provider configuration',
    async (mode) => {
      const fixture = await paidOrder();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const key = crypto.randomUUID();
      const first = await fixture.refund(key);
      expect(first.status).toBe(200);
      await sql`delete from sellbase.idempotency_keys
        where key = ${key} and scope like ${`${fixture.store.storeId}:%`}`;
      const resolver = vi.spyOn(fixture.store.deps, 'payments');
      if (mode === 'missing') resolver.mockResolvedValue(null);
      else resolver.mockRejectedValue(new Error('Provider configuration unavailable'));
      const retry = await fixture.refund(key);
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual(first.body);
      expect(resolver).not.toHaveBeenCalled();
      expect(fixture.store.payments.refunds).toHaveLength(1);
      expect((await fixture.refund()).status).toBe(mode === 'missing' ? 400 : 500);
      expect(fixture.store.payments.refunds).toHaveLength(1);
    },
  );

  it('recovers a committed refund behind an incomplete HTTP claim', async () => {
    const fixture = await paidOrder();
    const key = crypto.randomUUID();
    const first = await fixture.refund(key);
    expect(first.status).toBe(200);
    await sql`update sellbase.idempotency_keys
      set response_status = null, response_body = null
      where key = ${key} and scope like ${`${fixture.store.storeId}:%`}`;
    const replay = await fixture.refund(key);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(fixture.store.payments.refunds).toHaveLength(1);
    expect(await fixture.refundEvents()).toHaveLength(1);
  });

  it('does not create a refund when an incomplete HTTP claim has no bound operation', async () => {
    const fixture = await paidOrder();
    const firstKey = crypto.randomUUID();
    expect((await fixture.refund(firstKey)).status).toBe(200);
    const unboundKey = crypto.randomUUID();
    await sql`insert into sellbase.idempotency_keys (scope, key, request_hash)
      select scope, ${unboundKey}, request_hash from sellbase.idempotency_keys
       where key = ${firstKey} and scope like ${`${fixture.store.storeId}:%`}`;
    const before = await fixture.detail();
    const replay = await fixture.refund(unboundKey);
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await fixture.detail()).toEqual(before);
    expect(fixture.store.payments.refunds).toHaveLength(1);
  });

  it('keeps a recovered response when the original request fails late', async () => {
    const fixture = await paidOrder();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let entered!: () => void;
    const reachedDetail = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const failDetail = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = true;
    const gatedSql = new Proxy(sql, {
      apply(target, thisArg, args) {
        const query = Array.isArray(args[0]) ? args[0].join(' ').replace(/\s+/g, ' ') : '';
        if (armed && query.includes('from sellbase.order_items i')) {
          armed = false;
          entered();
          return failDetail.then(() => {
            throw new Error('Original response failed after recovery');
          });
        }
        return Reflect.apply(target, thisArg, args) as unknown;
      },
    });
    const api = createApiApp(
      { ...fixture.store.deps, sql: gatedSql },
      { validateResponses: true, rateLimitPerMinute: 10_000 },
    );
    const key = crypto.randomUUID();
    const body = {
      amount: 5000,
      reason: 'Late owner recovery',
      notify_customer: false,
      confirm: true,
    };
    const request = () =>
      Promise.resolve(
        api.request(`/sellbase-api/v1/orders/${fixture.id}/refunds`, {
          method: 'POST',
          headers: {
            authorization: `${API_TOKEN_AUTH_SCHEME} ${fixture.token}`,
            'content-type': 'application/json',
            'idempotency-key': key,
          },
          body: JSON.stringify(body),
        }),
      );
    const requests: Promise<Response>[] = [];
    try {
      const original = request();
      requests.push(original);
      await Promise.race([
        reachedDetail,
        original.then((response) => {
          throw new Error(`Original returned ${response.status} before the detail gate`);
        }),
      ]);
      expect(await fixture.detail()).toMatchObject({ amount_refunded: 5000 });
      const recovering = request();
      requests.push(recovering);
      const recovered = await recovering;
      const recoveredBody: unknown = await recovered.json();
      expect(recovered.status, JSON.stringify(recoveredBody)).toBe(200);
      expect(recoveredBody).toMatchObject({ amount_refunded: 5000 });
      release();
      expect((await original).status).toBe(500);
      const [cached] = await sql<{ response_status: number; response_body: unknown }[]>`
        select response_status, response_body from sellbase.idempotency_keys
         where key = ${key} and scope like ${`${fixture.store.storeId}:%`}`;
      expect(cached).toEqual({ response_status: 200, response_body: recoveredBody });
      const replay = await request();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(recoveredBody);
      expect(fixture.store.payments.refunds).toHaveLength(1);
      expect(await fixture.refundEvents()).toHaveLength(1);
    } finally {
      release();
      await Promise.allSettled(requests);
    }
  });

  it('keeps incomplete claims for other mutations blocked', async () => {
    const fixture = await paidOrder();
    const key = crypto.randomUUID();
    const request = () =>
      fixture.store.request('POST', `/orders/${fixture.id}/notes`, {
        token: fixture.token,
        headers: { 'idempotency-key': key },
        body: { note: 'Incomplete non-refund request' },
      });
    const first = await request();
    expect(first.status).toBe(200);
    await sql`update sellbase.idempotency_keys
      set response_status = null, response_body = null
      where key = ${key} and scope like ${`${fixture.store.storeId}:%`}`;
    expect((await request()).status).toBe(409);
    expect(await fixture.detail()).toEqual(first.body);
    expect(fixture.store.payments.refunds).toHaveLength(0);
  });
});

describe('cancellation recovery after a committed refund', () => {
  it('preserves the original refund and body binding after the cancellation transaction fails', async () => {
    const fixture = await paidOrder();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let armed = true;
    let failures = 0;
    const failingSql = new Proxy(sql, {
      get(target, property, receiver) {
        if (property === 'begin') {
          return (callback: (tx: TransactionSql) => Promise<unknown>) =>
            target.begin(async (tx) =>
              callback(
                new Proxy(tx, {
                  apply(transaction, thisArg, args) {
                    const query = Array.isArray(args[0])
                      ? args[0].join(' ').replace(/\s+/g, ' ')
                      : '';
                    if (
                      armed &&
                      query.includes("update sellbase.orders set status = 'cancelled'")
                    ) {
                      armed = false;
                      failures += 1;
                      throw new Error('Cancellation failed after its refund committed');
                    }
                    return Reflect.apply(transaction, thisArg, args) as unknown;
                  },
                }),
              ),
            );
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const api = createApiApp(
      { ...fixture.store.deps, sql: failingSql },
      { validateResponses: true, rateLimitPerMinute: 10_000 },
    );
    const key = crypto.randomUUID();
    const original = {
      reason: 'Cancellation recovery',
      refund: true,
      restock: true,
      notify_customer: false,
      confirm: true,
    };
    const request = async (body = original) => {
      const response = await api.request(`/sellbase-api/v1/orders/${fixture.id}/cancel`, {
        method: 'POST',
        headers: {
          authorization: `${API_TOKEN_AUTH_SCHEME} ${fixture.token}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const inventory = async () =>
      (
        await sql`
      select on_hand, reserved from sellbase.inventory_levels where variant_id = ${fixture.variantId}`
      )[0];
    expect((await request()).status).toBe(500);
    expect(failures).toBe(1);
    const committed = await fixture.detail();
    expect(committed).toMatchObject({ status: 'open', payment_status: 'refunded' });
    expect(committed.amount_refunded).toBe(committed.amount_paid);
    expect(await inventory()).toEqual({ on_hand: 0, reserved: 0 });
    const changed = await request({
      ...original,
      refund: false,
      restock: false,
      reason: 'Changed body',
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await fixture.detail()).toEqual(committed);
    const recovered = await request();
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({
      status: 'cancelled',
      amount_refunded: committed.amount_paid,
      payment_status: 'refunded',
    });
    expect(fixture.store.payments.refunds).toHaveLength(1);
    expect(await fixture.refundEvents()).toHaveLength(1);
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 0 });
    const timeline = await sql`
      select data from sellbase.order_events where order_id = ${fixture.id} and type = 'order.cancelled'`;
    expect(timeline).toHaveLength(1);
    expect(timeline[0]?.data).toMatchObject({ refunded: committed.amount_paid, restock: true });
    const audit = await sql`
      select diff from sellbase.audit_log where entity_id = ${fixture.id} and action = 'order.cancelled'`;
    expect(audit).toHaveLength(1);
    expect(audit[0]?.diff).toMatchObject({ refunded: committed.amount_paid, restock: true });
    const events = await sql`
      select payload from sellbase.events where entity_id = ${fixture.id} and type = 'order.cancelled'`;
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ refunded_amount: committed.amount_paid });
    const replay = await request();
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(recovered.body);
    expect(fixture.store.payments.refunds).toHaveLength(1);
    expect(await inventory()).toEqual({ on_hand: 1, reserved: 0 });
  });
});

async function refundEffectCounts(orderId: string) {
  const [row] = await sql<
    {
      amount_refunded: number;
      events: number;
      timeline: number;
      audit: number;
    }[]
  >`
    select o.amount_refunded,
      (select count(*)::integer from sellbase.events
        where entity_id = o.id and type = 'refund.created') as events,
      (select count(*)::integer from sellbase.order_events
        where order_id = o.id and type = 'refund.created') as timeline,
      (select count(*)::integer from sellbase.audit_log
        where entity_id = o.id and action = 'refund.created') as audit
      from sellbase.orders o where o.id = ${orderId}`;
  if (!row) throw new Error('Expected refund fixture order');
  return row;
}

describe('automatic recovery of a provider-success/local-unknown refund', () => {
  it.each(['lost response', 'local rollback'] as const)(
    'recovers one accepted provider refund after %s without another refund POST',
    async (fault) => {
      const fixture = await paidOrder();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const adapter = fixture.store.payments.adapter;
      const originalRefund = adapter.refund.bind(adapter);
      if (fault === 'lost response') {
        vi.spyOn(adapter, 'refund').mockImplementationOnce(async (input) => {
          await originalRefund(input);
          throw new Error('Injected response loss after provider acceptance');
        });
      }
      let armed = fault === 'local rollback';
      let rollbackHits = 0;
      const failingSql = new Proxy(sql, {
        get(target, property, receiver) {
          if (property === 'begin') {
            return (callback: (tx: TransactionSql) => Promise<unknown>) =>
              target.begin(async (tx) =>
                callback(
                  new Proxy(tx, {
                    apply(transaction, thisArg, args) {
                      const query = Array.isArray(args[0])
                        ? args[0].join(' ').replace(/\s+/g, ' ')
                        : '';
                      if (armed && query.includes('update sellbase.orders set amount_refunded')) {
                        armed = false;
                        rollbackHits++;
                        throw new Error('Injected local finalization rollback');
                      }
                      return Reflect.apply(transaction, thisArg, args) as unknown;
                    },
                  }),
                ),
              );
          }
          return Reflect.get(target, property, receiver) as unknown;
        },
      });
      const firstApi = createApiApp(
        { ...fixture.store.deps, sql: failingSql },
        { validateResponses: true, rateLimitPerMinute: 10_000 },
      );
      const retryApi = createApiApp(fixture.store.deps, {
        validateResponses: true,
        rateLimitPerMinute: 10_000,
      });
      const key = crypto.randomUUID();
      const body = {
        amount: 5000,
        reason: 'Unknown-outcome recovery fixture',
        notify_customer: false,
        confirm: true,
      };
      const request = async (
        api: ReturnType<typeof createApiApp>,
        keyValue = key,
        payload = body,
      ) => {
        const response = await api.request(`/sellbase-api/v1/orders/${fixture.id}/refunds`, {
          method: 'POST',
          headers: {
            authorization: `${API_TOKEN_AUTH_SCHEME} ${fixture.token}`,
            'content-type': 'application/json',
            'idempotency-key': keyValue,
          },
          body: JSON.stringify(payload),
        });
        return { status: response.status, body: await response.json() };
      };
      expect((await request(firstApi)).status).toBe(500);
      expect(rollbackHits).toBe(fault === 'local rollback' ? 1 : 0);
      expect(fixture.store.payments.refunds).toHaveLength(1);
      expect(fixture.store.payments.refundLedger.size).toBe(1);
      const [pending] = await sql<
        {
          id: string;
          status: string;
          provider_refund_id: string | null;
          reconciliation_version: number;
          notify_customer: boolean;
          request_key_hash: string;
          request_body_hash: string;
        }[]
      >`
        select r.id, r.status, r.provider_refund_id, r.reconciliation_version,
               r.notify_customer, r.request_key_hash, r.request_body_hash
          from sellbase.refunds r join sellbase.payments p on p.id = r.payment_id
         where p.order_id = ${fixture.id}`;
      if (!pending) throw new Error('Expected durable pending refund');
      expect(pending).toMatchObject({
        status: 'pending',
        provider_refund_id: null,
        reconciliation_version: 1,
        notify_customer: false,
      });
      expect(pending.request_key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(pending.request_body_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(await refundEffectCounts(fixture.id)).toEqual({
        amount_refunded: 0,
        events: 0,
        timeline: 0,
        audit: 0,
      });
      expect((await request(retryApi)).status).toBe(409);
      expect((await request(retryApi, crypto.randomUUID())).status).toBe(409);
      const changed = await request(retryApi, key, { ...body, reason: 'Changed request' });
      expect(changed.status).toBe(409);
      expect(changed.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(fixture.store.payments.refunds).toHaveLength(1);
      await runJobs(fixture.store.deps, { storeId: fixture.store.storeId });
      const accepted = fixture.store.payments.refundLedger.get(`refund-${pending.id}`);
      if (!accepted) throw new Error('Expected independent provider acceptance');
      const [completed] = await sql`
        select status, provider_refund_id, request_key_hash, request_body_hash,
               reconcile_locked_at, reconcile_attempts
          from sellbase.refunds where id = ${pending.id}`;
      expect(completed).toMatchObject({
        status: 'succeeded',
        provider_refund_id: accepted.result.provider_refund_id,
        request_key_hash: pending.request_key_hash,
        request_body_hash: pending.request_body_hash,
        reconcile_locked_at: null,
        reconcile_attempts: 1,
      });
      expect(await refundEffectCounts(fixture.id)).toEqual({
        amount_refunded: 5000,
        events: 1,
        timeline: 1,
        audit: 1,
      });
      const recovered = await request(retryApi);
      expect(recovered.status).toBe(200);
      expect(recovered.body).toMatchObject({
        amount_refunded: 5000,
        payment_status: 'partially_refunded',
      });
      await runJobs(fixture.store.deps, { storeId: fixture.store.storeId });
      expect((await request(retryApi)).body).toEqual(recovered.body);
      expect(fixture.store.payments.refunds).toHaveLength(1);
      expect(fixture.store.payments.refundLedger.size).toBe(1);
      expect(fixture.store.payments.refundLookups).toHaveLength(1);
      expect(await refundEffectCounts(fixture.id)).toEqual({
        amount_refunded: 5000,
        events: 1,
        timeline: 1,
        audit: 1,
      });
      const [notices] = await sql<{ n: number }[]>`
        select count(*)::integer as n from sellbase.notifications
         where store_id = ${fixture.store.storeId} and template = 'order_refunded'`;
      expect(notices?.n).toBe(0);
    },
  );
});

it('recovers a cancellation refund without cancelling or restocking until the original request is replayed', async () => {
  const fixture = await paidOrder();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const originalRefund = fixture.store.payments.adapter.refund.bind(fixture.store.payments.adapter);
  vi.spyOn(fixture.store.payments.adapter, 'refund').mockImplementationOnce(async (input) => {
    await originalRefund(input);
    throw new Error('Injected cancellation refund response loss');
  });
  const key = crypto.randomUUID();
  const original = {
    reason: 'Cancellation recovery after provider acceptance',
    refund: true,
    restock: true,
    notify_customer: false,
    confirm: true,
  };
  const request = async (body = original) => {
    const response = await fixture.store.api.request(
      `/sellbase-api/v1/orders/${fixture.id}/cancel`,
      {
        method: 'POST',
        headers: {
          authorization: `${API_TOKEN_AUTH_SCHEME} ${fixture.token}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      },
    );
    return { status: response.status, body: await response.json() };
  };
  const inventory = async () =>
    (
      await sql`
    select on_hand, reserved from sellbase.inventory_levels where variant_id = ${fixture.variantId}`
    )[0];
  const beforeInventory = await inventory();
  expect((await request()).status).toBe(500);
  expect(fixture.store.payments.refunds).toHaveLength(1);
  await runJobs(fixture.store.deps, { storeId: fixture.store.storeId });
  const recoveredRefund = await fixture.detail();
  expect(recoveredRefund).toMatchObject({ status: 'open', payment_status: 'refunded' });
  expect(recoveredRefund.amount_refunded).toBe(recoveredRefund.amount_paid);
  expect(await inventory()).toEqual(beforeInventory);
  const [refund] = await sql`
    select r.status, r.notify_customer from sellbase.refunds r
    join sellbase.payments p on p.id = r.payment_id where p.order_id = ${fixture.id}`;
  expect(refund).toMatchObject({ status: 'succeeded', notify_customer: false });
  expect(
    await sql`
    select id from sellbase.events where entity_id = ${fixture.id} and type = 'order.cancelled'`,
  ).toHaveLength(0);
  expect(
    await sql`
    select id from sellbase.order_events where order_id = ${fixture.id} and type = 'order.cancelled'`,
  ).toHaveLength(0);
  const changed = await request({ ...original, restock: false });
  expect(changed.status).toBe(409);
  expect(changed.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  const cancelled = await request();
  expect(cancelled.status).toBe(200);
  expect(cancelled.body).toMatchObject({
    status: 'cancelled',
    amount_refunded: recoveredRefund.amount_paid,
  });
  expect(await inventory()).toEqual({ on_hand: 1, reserved: 0 });
  expect((await request()).body).toEqual(cancelled.body);
  expect(fixture.store.payments.refunds).toHaveLength(1);
  expect(fixture.store.payments.refundLedger.size).toBe(1);
  expect(fixture.store.payments.refundLookups).toHaveLength(1);
  expect(await fixture.refundEvents()).toHaveLength(1);
  expect(
    await sql`
    select id from sellbase.events where entity_id = ${fixture.id} and type = 'order.cancelled'`,
  ).toHaveLength(1);
  expect(
    await sql`
    select id from sellbase.audit_log where entity_id = ${fixture.id} and action = 'order.cancelled'`,
  ).toHaveLength(1);
  await runJobs(fixture.store.deps, { storeId: fixture.store.storeId });
  expect(
    await sql`
    select id from sellbase.notifications where store_id = ${fixture.store.storeId}
      and template in ('order_refunded', 'order_cancelled')`,
  ).toHaveLength(0);
});

describe('refund worker eligibility', () => {
  it.each([
    {
      name: 'immediate initial work after a clock regression',
      clockAhead: true,
      futureInitial: false,
      attempts: 0,
      lease: 'none',
      legacy: false,
      eligible: true,
    },
    {
      name: 'explicitly scheduled future initial work',
      clockAhead: true,
      futureInitial: true,
      attempts: 0,
      lease: 'none',
      legacy: false,
      eligible: false,
    },
    {
      name: 'a future retry equal to its creation timestamp',
      clockAhead: true,
      futureInitial: false,
      attempts: 1,
      lease: 'none',
      legacy: false,
      eligible: false,
    },
    {
      name: 'an active lease',
      clockAhead: false,
      futureInitial: false,
      attempts: 0,
      lease: 'active',
      legacy: false,
      eligible: false,
    },
    {
      name: 'an expired lease',
      clockAhead: false,
      futureInitial: false,
      attempts: 1,
      lease: 'expired',
      legacy: false,
      eligible: true,
    },
    {
      name: 'a legacy operation without recovery context',
      clockAhead: false,
      futureInitial: false,
      attempts: 0,
      lease: 'none',
      legacy: true,
      eligible: false,
    },
  ])('handles $name', async (testCase) => {
    const fixture = await paidOrder();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const adapter = fixture.store.payments.adapter;
    const accept = adapter.refund.bind(adapter);
    const provider = vi.spyOn(adapter, 'refund').mockImplementationOnce(async (input) => {
      await accept(input);
      throw new Error('Injected lost response for eligibility fixture');
    });
    const key = crypto.randomUUID();
    expect((await fixture.refund(key)).status).toBe(500);
    const [operation] = await sql<{ id: string }[]>`
      select id from sellbase.refunds
       where store_id = ${fixture.store.storeId} and order_id = ${fixture.id}
         and reconciliation_version = 1`;
    if (!operation) throw new Error('Expected a new bound refund operation');

    const changed = await sql`
      update sellbase.refunds
         set reconcile_attempts = ${testCase.attempts},
             reconcile_locked_at = case
               when ${testCase.lease} = 'active' then now()
               when ${testCase.lease} = 'expired' then now() - interval '6 minutes'
               else null end,
             created_at = case when ${testCase.clockAhead}
               then now() + interval '1 hour' else now() end,
             reconcile_next_attempt_at = case
               when ${testCase.futureInitial} then now() + interval '2 hours'
               when ${testCase.clockAhead} then now() + interval '1 hour'
               else now() - interval '1 minute' end
       where id = ${operation.id} and store_id = ${fixture.store.storeId}
         and reconciliation_version = 1 and status = 'pending'
       returning id`;
    expect(changed).toHaveLength(1);
    if (testCase.legacy) {
      const legacy = await sql`
        update sellbase.refunds
           set reconciliation_version = null, provider = null,
               provider_account_id = null, provider_mode = null,
               provider_payment_id = null, currency = null, order_id = null,
               notify_customer = null, actor_type = null
         where id = ${operation.id} and store_id = ${fixture.store.storeId}
           and reconciliation_version = 1 and status = 'pending'
         returning id`;
      expect(legacy).toHaveLength(1);
    }
    const readState = async () => {
      const [row] = await sql`
        select status, provider_refund_id, reconciliation_version,
               reconcile_attempts, reconcile_locked_at::text,
               reconcile_next_attempt_at::text, reconcile_checked_at::text,
               reconcile_last_error, created_at::text
          from sellbase.refunds
         where id = ${operation.id} and store_id = ${fixture.store.storeId}`;
      if (!row) throw new Error('Expected the eligibility fixture refund');
      return row;
    };
    const before = await readState();
    expect(
      await reconcileRefunds(fixture.store.deps, {
        storeId: fixture.store.storeId,
      }),
    ).toEqual({ resolved: testCase.eligible ? 1 : 0, pending: 0, skipped: 0 });

    const after = await readState();
    if (testCase.eligible) {
      expect(after).toMatchObject({
        status: 'succeeded',
        reconciliation_version: 1,
        reconcile_attempts: testCase.attempts + 1,
        reconcile_locked_at: null,
      });
      expect(after.provider_refund_id).toBeTruthy();
      expect((await fixture.refund(key)).status).toBe(200);
    } else {
      expect(after).toEqual(before);
    }
    expect(await fixture.detail()).toMatchObject({
      amount_refunded: testCase.eligible ? 5000 : 0,
      payment_status: testCase.eligible ? 'partially_refunded' : 'paid',
    });
    expect(await fixture.refundEvents()).toHaveLength(testCase.eligible ? 1 : 0);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(fixture.store.payments.refunds).toHaveLength(1);
    expect(fixture.store.payments.refundLedger.size).toBe(1);
    expect(fixture.store.payments.refundLookups).toHaveLength(testCase.eligible ? 1 : 0);
  });
});

type RefundRaceFixture = Awaited<ReturnType<typeof paidOrder>>;

function refundBarrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitForRefundBarrier<T>(
  reached: Promise<T>,
  running: Promise<unknown>,
  label: string,
): Promise<T> {
  return Promise.race([
    reached,
    running.then(() => {
      throw new Error(`${label} completed before its barrier`);
    }),
  ]);
}

async function refundRaceState(fixture: RefundRaceFixture) {
  const rows = await sql<
    {
      id: string;
      status: RefundResult['status'];
      provider_refund_id: string | null;
      reconcile_attempts: number;
      reconcile_locked_at: string | null;
      reconcile_next_attempt_at: string;
      reconcile_checked_at: string | null;
      reconcile_last_error: string | null;
    }[]
  >`
    select id, status, provider_refund_id, reconcile_attempts,
           reconcile_locked_at::text, reconcile_next_attempt_at::text,
           reconcile_checked_at::text, reconcile_last_error
      from sellbase.refunds
     where store_id = ${fixture.store.storeId} and order_id = ${fixture.id}
       and reconciliation_version = 1`;
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (!row) throw new Error('Expected the bound refund claim');
  return row;
}

async function expectRefundRaceEffects(fixture: RefundRaceFixture, succeeded: boolean) {
  const [effects] = await sql<
    {
      amount_refunded: number;
      payment_status: string;
      refund_rows: number;
      successful_refunds: number;
      timeline: number;
      audit: number;
      events: number;
    }[]
  >`
    select o.amount_refunded, o.payment_status,
      (select count(*)::int from sellbase.refunds r
        join sellbase.payments p on p.id = r.payment_id
        where r.store_id = ${fixture.store.storeId} and p.order_id = o.id) as refund_rows,
      (select count(*)::int from sellbase.refunds r
        join sellbase.payments p on p.id = r.payment_id
        where r.store_id = ${fixture.store.storeId} and p.order_id = o.id
          and r.status = 'succeeded') as successful_refunds,
      (select count(*)::int from sellbase.order_events
        where store_id = ${fixture.store.storeId} and order_id = o.id
          and type = 'refund.created') as timeline,
      (select count(*)::int from sellbase.audit_log
        where store_id = ${fixture.store.storeId} and entity_id = o.id
          and entity = 'order' and action = 'refund.created') as audit,
      (select count(*)::int from sellbase.events
        where store_id = ${fixture.store.storeId} and entity_id = o.id
          and entity = 'order' and type = 'refund.created') as events
      from sellbase.orders o
     where o.id = ${fixture.id} and o.store_id = ${fixture.store.storeId}`;
  expect(effects).toEqual({
    amount_refunded: succeeded ? 5000 : 0,
    payment_status: succeeded ? 'partially_refunded' : 'paid',
    refund_rows: 1,
    successful_refunds: succeeded ? 1 : 0,
    timeline: succeeded ? 1 : 0,
    audit: succeeded ? 1 : 0,
    events: succeeded ? 1 : 0,
  });
}

describe('refund reconciliation ownership races', () => {
  it.each(['succeeded', 'pending'] as const)(
    'uses the worker outcome when the original provider reply arrives late as %s',
    async (originalStatus) => {
      const fixture = await paidOrder(),
        key = crypto.randomUUID();
      const adapter = fixture.store.payments.adapter,
        accept = adapter.refund.bind(adapter);
      const posted = refundBarrier<RefundResult>(),
        releaseOriginal = refundBarrier<undefined>();
      const provider = vi.spyOn(adapter, 'refund').mockImplementationOnce(async (input) => {
        const result = await accept(input);
        posted.resolve(result);
        await releaseOriginal.promise;
        return { ...result, status: originalStatus };
      });
      const original = fixture.refund(key);
      try {
        const accepted = await waitForRefundBarrier(posted.promise, original, 'Original refund');
        expect(
          await reconcileRefunds(fixture.store.deps, { storeId: fixture.store.storeId }),
        ).toEqual({ resolved: 1, pending: 0, skipped: 0 });
        const committed = await refundRaceState(fixture);
        expect(committed).toMatchObject({
          status: 'succeeded',
          provider_refund_id: accepted.provider_refund_id,
          reconcile_attempts: 1,
          reconcile_locked_at: null,
        });
        await expectRefundRaceEffects(fixture, true);
        releaseOriginal.resolve(undefined);
        const response = await original;
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ amount_refunded: 5000 });
        // A late original reply cannot downgrade a committed outcome or retry metadata.
        expect(await refundRaceState(fixture)).toEqual(committed);
        await expectRefundRaceEffects(fixture, true);
        expect((await fixture.refund(key)).status).toBe(200);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(fixture.store.payments.refunds).toHaveLength(1);
        expect(fixture.store.payments.refundLookups).toHaveLength(1);
      } finally {
        releaseOriginal.resolve(undefined);
        await Promise.allSettled([original]);
      }
    },
  );

  it('preserves an active worker lease when the original response reports pending', async () => {
    const fixture = await paidOrder(),
      key = crypto.randomUUID();
    const adapter = fixture.store.payments.adapter,
      accept = adapter.refund.bind(adapter);
    const lookup = adapter.lookupRefund;
    if (!lookup) throw new Error('Expected the recoverable fake adapter');
    const posted = refundBarrier<RefundResult>(),
      releaseOriginal = refundBarrier<undefined>();
    const lookupEntered = refundBarrier<undefined>(),
      releaseLookup = refundBarrier<undefined>();
    const provider = vi.spyOn(adapter, 'refund').mockImplementationOnce(async (input) => {
      const result = await accept(input);
      posted.resolve(result);
      await releaseOriginal.promise;
      return { ...result, status: 'pending' };
    });
    const lookupSpy = vi.spyOn(adapter, 'lookupRefund').mockImplementationOnce(async (input) => {
      const result = await lookup.call(adapter, input);
      if (!result) throw new Error('Expected the accepted provider refund');
      lookupEntered.resolve(undefined);
      await releaseLookup.promise;
      return result;
    });
    const active: Promise<unknown>[] = [],
      original = fixture.refund(key);
    active.push(original);
    try {
      const accepted = await waitForRefundBarrier(posted.promise, original, 'Original refund');
      const worker = reconcileRefunds(fixture.store.deps, { storeId: fixture.store.storeId });
      active.push(worker);
      await waitForRefundBarrier(lookupEntered.promise, worker, 'Refund worker');
      const leased = await refundRaceState(fixture);
      expect(leased.reconcile_attempts).toBe(1);
      expect(leased.reconcile_locked_at).not.toBeNull();
      releaseOriginal.resolve(undefined);
      expect((await original).status).toBe(409);
      expect(await refundRaceState(fixture)).toMatchObject({
        status: 'pending',
        provider_refund_id: accepted.provider_refund_id,
        reconcile_attempts: leased.reconcile_attempts,
        reconcile_locked_at: leased.reconcile_locked_at,
        reconcile_next_attempt_at: leased.reconcile_next_attempt_at,
      });
      await expectRefundRaceEffects(fixture, false);
      expect(
        await reconcileRefunds(fixture.store.deps, { storeId: fixture.store.storeId }),
      ).toEqual({ resolved: 0, pending: 0, skipped: 0 });
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      releaseLookup.resolve(undefined);
      expect(await worker).toEqual({ resolved: 1, pending: 0, skipped: 0 });
      expect(await refundRaceState(fixture)).toMatchObject({
        status: 'succeeded',
        reconcile_attempts: 1,
        reconcile_locked_at: null,
      });
      await expectRefundRaceEffects(fixture, true);
      expect((await fixture.refund(key)).status).toBe(200);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(fixture.store.payments.refunds).toHaveLength(1);
      expect(fixture.store.payments.refundLookups).toHaveLength(1);
    } finally {
      releaseOriginal.resolve(undefined);
      releaseLookup.resolve(undefined);
      await Promise.allSettled(active);
    }
  });

  it.each(['success', 'defer'] as const)(
    'fences a stale worker %s after an expired lease is reclaimed',
    async (staleOutcome) => {
      const fixture = await paidOrder(),
        key = crypto.randomUUID();
      const adapter = fixture.store.payments.adapter,
        accept = adapter.refund.bind(adapter);
      const lookup = adapter.lookupRefund;
      if (!lookup) throw new Error('Expected the recoverable fake adapter');
      const provider = vi.spyOn(adapter, 'refund').mockImplementationOnce(async (input) => ({
        ...(await accept(input)),
        status: 'pending',
      }));
      expect((await fixture.refund(key)).status).toBe(409);
      const pending = await refundRaceState(fixture);
      const due = await sql`
        update sellbase.refunds set reconcile_next_attempt_at = now() - interval '1 second'
         where id = ${pending.id} and store_id = ${fixture.store.storeId}
           and reconciliation_version = 1 and status = 'pending'
           and reconcile_attempts = 0 and reconcile_locked_at is null returning id`;
      expect(due).toHaveLength(1);
      const firstEntered = refundBarrier<undefined>(),
        secondEntered = refundBarrier<undefined>();
      const releaseFirst = refundBarrier<undefined>(),
        releaseSecond = refundBarrier<undefined>();
      const lookupSpy = vi
        .spyOn(adapter, 'lookupRefund')
        .mockImplementationOnce(async (input) => {
          const result = await lookup.call(adapter, input);
          if (!result) throw new Error('Expected the accepted provider refund');
          firstEntered.resolve(undefined);
          await releaseFirst.promise;
          if (staleOutcome === 'defer') throw new Error('Injected stale lookup failure');
          return result;
        })
        .mockImplementationOnce(async (input) => {
          const result = await lookup.call(adapter, input);
          if (!result) throw new Error('Expected the accepted provider refund');
          secondEntered.resolve(undefined);
          await releaseSecond.promise;
          return result;
        });
      const active: Promise<unknown>[] = [];
      try {
        const first = reconcileRefunds(fixture.store.deps, { storeId: fixture.store.storeId });
        active.push(first);
        await waitForRefundBarrier(firstEntered.promise, first, 'First refund worker');
        const leased = await refundRaceState(fixture);
        expect(leased.reconcile_attempts).toBe(1);
        expect(leased.reconcile_locked_at).not.toBeNull();
        // Expire only the observed lease; text equality preserves PostgreSQL precision.
        const expired = await sql`
          update sellbase.refunds set reconcile_locked_at = now() - interval '6 minutes'
           where id = ${leased.id} and store_id = ${fixture.store.storeId}
             and reconciliation_version = 1 and status = 'pending'
             and reconcile_attempts = ${leased.reconcile_attempts}
             and reconcile_locked_at::text = ${leased.reconcile_locked_at}
           returning id`;
        expect(expired).toHaveLength(1);
        const second = reconcileRefunds(fixture.store.deps, { storeId: fixture.store.storeId });
        active.push(second);
        await waitForRefundBarrier(secondEntered.promise, second, 'Second refund worker');
        const replacement = await refundRaceState(fixture);
        expect(replacement.reconcile_attempts).toBe(2);
        expect(replacement.reconcile_locked_at).not.toBeNull();
        // The stale owner must not alter the replacement's still-pending claim.
        releaseFirst.resolve(undefined);
        expect(await first).toEqual({ resolved: 0, pending: 0, skipped: 1 });
        expect(await refundRaceState(fixture)).toEqual(replacement);
        await expectRefundRaceEffects(fixture, false);
        releaseSecond.resolve(undefined);
        expect(await second).toEqual({ resolved: 1, pending: 0, skipped: 0 });
        expect(await refundRaceState(fixture)).toMatchObject({
          status: 'succeeded',
          reconcile_attempts: 2,
          reconcile_locked_at: null,
        });
        await expectRefundRaceEffects(fixture, true);
        expect((await fixture.refund(key)).status).toBe(200);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(fixture.store.payments.refunds).toHaveLength(1);
        expect(lookupSpy).toHaveBeenCalledTimes(2);
        expect(fixture.store.payments.refundLookups).toHaveLength(2);
      } finally {
        releaseFirst.resolve(undefined);
        releaseSecond.resolve(undefined);
        await Promise.allSettled(active);
      }
    },
  );
});

it('keeps one financial outcome when the original succeeds before a blocked worker returns', async () => {
  const fixture = await paidOrder(),
    key = crypto.randomUUID();
  const adapter = fixture.store.payments.adapter,
    accept = adapter.refund.bind(adapter);
  const lookup = adapter.lookupRefund;
  if (!lookup) throw new Error('Expected the recoverable fake adapter');
  const posted = refundBarrier<RefundResult>(),
    releaseOriginal = refundBarrier<undefined>();
  const lookupEntered = refundBarrier<undefined>(),
    releaseLookup = refundBarrier<undefined>();
  const provider = vi.spyOn(adapter, 'refund').mockImplementationOnce(async (input) => {
    const result = await accept(input);
    posted.resolve(result);
    await releaseOriginal.promise;
    return result;
  });
  const lookupSpy = vi.spyOn(adapter, 'lookupRefund').mockImplementationOnce(async (input) => {
    const result = await lookup.call(adapter, input);
    if (!result) throw new Error('Expected the accepted provider refund');
    lookupEntered.resolve(undefined);
    await releaseLookup.promise;
    return result;
  });
  const active: Promise<unknown>[] = [],
    original = fixture.refund(key);
  active.push(original);
  try {
    const accepted = await waitForRefundBarrier(posted.promise, original, 'Original refund');
    const worker = reconcileRefunds(fixture.store.deps, { storeId: fixture.store.storeId });
    active.push(worker);
    await waitForRefundBarrier(lookupEntered.promise, worker, 'Refund worker');
    const leased = await refundRaceState(fixture);
    expect(leased).toMatchObject({ status: 'pending', reconcile_attempts: 1 });
    expect(leased.reconcile_locked_at).not.toBeNull();
    await expectRefundRaceEffects(fixture, false);
    // The original request commits while the worker still holds its provider read.
    releaseOriginal.resolve(undefined);
    const response = await original;
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ amount_refunded: 5000 });
    const committed = await refundRaceState(fixture);
    expect(committed).toMatchObject({
      status: 'succeeded',
      provider_refund_id: accepted.provider_refund_id,
      reconcile_attempts: 1,
      reconcile_locked_at: null,
    });
    await expectRefundRaceEffects(fixture, true);
    // The late worker observes the terminal outcome without applying it again.
    releaseLookup.resolve(undefined);
    expect(await worker).toEqual({ resolved: 0, pending: 0, skipped: 1 });
    expect(await refundRaceState(fixture)).toEqual(committed);
    await expectRefundRaceEffects(fixture, true);
    expect((await fixture.refund(key)).status).toBe(200);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(fixture.store.payments.refunds).toHaveLength(1);
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    expect(fixture.store.payments.refundLookups).toHaveLength(1);
  } finally {
    releaseOriginal.resolve(undefined);
    releaseLookup.resolve(undefined);
    await Promise.allSettled(active);
  }
});
