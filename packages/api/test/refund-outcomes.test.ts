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
