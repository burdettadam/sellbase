import {
  DEFAULT_AGENT_SCOPES,
  type ProviderRefund,
  type RefundLookupInput,
  type RefundResult,
} from '@sellbase/core';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { prepareProviderRefund, recordProviderRefund } from '../src/refund-provider-events.js';
import { reconcileRefunds } from '../src/refund-reconciliation.js';
import { createTestStore, sendWebhook, sql } from './helpers.js';

async function fixture() {
  const store = await createTestStore();
  const token = await store.token([...DEFAULT_AGENT_SCOPES, 'refunds:write']);
  const [order] = await sql<{ id: string }[]>`
    insert into sellbase.orders
      (store_id, number, email, currency, subtotal_amount, total_amount, amount_paid,
       status, payment_status, fulfillment_status)
    values (${store.storeId}, 1001, 'buyer@test.dev', 'MXN', 10000, 10000, 10000,
            'open', 'paid', 'unfulfilled') returning id`;
  if (!order) throw new Error('Missing order');
  const paymentIntent = `pi_test_${crypto.randomUUID()}`;
  const [payment] = await sql<{ id: string }[]>`
    insert into sellbase.payments
      (store_id, order_id, provider, provider_payment_id, method, kind, amount, currency, status)
    values (${store.storeId}, ${order.id}, 'stripe', ${paymentIntent}, 'card',
            'charge', 10000, 'MXN', 'succeeded') returning id`;
  if (!payment) throw new Error('Missing payment');
  const current: ProviderRefund = {
    provider_refund_id: `re_${crypto.randomUUID()}`,
    provider_payment_id: paymentIntent,
    payment_store_id: store.storeId,
    amount: 2500,
    currency: 'MXN',
    status: 'succeeded',
  };
  const retrieve = vi.fn<(id: string) => Promise<ProviderRefund>>(async () =>
    structuredClone(current),
  );
  store.payments.adapter.retrieveRefund = retrieve;
  const lookup = vi.fn<(input: RefundLookupInput) => Promise<RefundResult | null>>(
    async (input) => {
      input.signal?.throwIfAborted();
      if (
        input.refund_id !== current.refund_id ||
        input.store_id !== store.storeId ||
        input.order_id !== order.id ||
        input.provider_account_id !== store.payments.accountId ||
        input.provider_mode !== 'test' ||
        input.provider_payment_id !== current.provider_payment_id ||
        input.amount !== current.amount ||
        input.currency !== current.currency ||
        (input.provider_refund_id != null &&
          input.provider_refund_id !== current.provider_refund_id)
      )
        throw new Error('Synthetic durable refund identity mismatch');
      return { provider_refund_id: current.provider_refund_id, status: current.status };
    },
  );
  store.payments.adapter.lookupRefund = lookup;
  const event = (overrides: Partial<ProviderRefund> = {}, id = `evt_${crypto.randomUUID()}`) => ({
    id,
    data: {
      ...current,
      ...overrides,
      type: 'refund.updated' as const,
      provider_event_id: id,
    },
  });
  const send = (overrides: Partial<ProviderRefund> = {}, id?: string) =>
    sendWebhook(store, event(overrides, id));
  const state = async () => {
    const [ledger] = await sql`
      select amount_refunded, payment_status, status, fulfillment_status
        from sellbase.orders where id = ${order.id}`;
    const refunds = await sql`
      select id, amount, status, provider_refund_id, request_key_hash
        from sellbase.refunds where payment_id = ${payment.id} order by created_at, id`;
    const events = await sql`
      select type, payload from sellbase.events
       where entity_id = ${order.id} and type like 'refund.%' order by created_at, id`;
    const audits = await sql`
      select action from sellbase.audit_log
       where entity_id = ${order.id} and action like 'refund.%'`;
    return { ledger, refunds, events, audits };
  };
  const refund = (key = crypto.randomUUID(), amount = 2500, notify = false) =>
    store.request('POST', `/orders/${order.id}/refunds`, {
      token,
      headers: { 'idempotency-key': key },
      body: { amount, reason: 'Customer return', confirm: true, notify_customer: notify },
    });
  return {
    store,
    token,
    orderId: order.id,
    paymentId: payment.id,
    current,
    retrieve,
    lookup,
    event,
    send,
    state,
    refund,
  };
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sql.end();
});

describe('provider refund reconciliation', () => {
  it('records partial/full Dashboard refunds once and leaves order fulfillment unchanged', async () => {
    const f = await fixture();
    const id = `evt_${crypto.randomUUID()}`;
    expect((await f.send({}, id)).status).toBe(200);
    expect((await f.send({}, id)).body.outcome).toBe('duplicate');
    expect((await f.send()).body.outcome).toBe('refund_unchanged');
    let state = await f.state();
    expect(state.ledger).toMatchObject({
      amount_refunded: 2500,
      payment_status: 'partially_refunded',
      status: 'open',
      fulfillment_status: 'unfulfilled',
    });
    expect(state.refunds).toHaveLength(1);
    expect(state.events).toHaveLength(1);
    expect(state.audits).toHaveLength(1);
    expect(state.events[0]?.payload.notify).toBe(false);
    f.current.provider_refund_id = `re_${crypto.randomUUID()}`;
    f.current.amount = 7500;
    expect((await f.send()).status).toBe(200);
    state = await f.state();
    expect(state.ledger).toMatchObject({
      amount_refunded: 10000,
      payment_status: 'refunded',
      status: 'open',
    });
    expect(state.refunds).toHaveLength(2);
    expect(state.events).toHaveLength(2);
    expect(f.store.payments.refunds).toHaveLength(0);
  });

  it('uses current provider state for old events and reverses a refund that later fails', async () => {
    const f = await fixture();
    f.current.status = 'pending';
    expect((await f.send()).status).toBe(200);
    expect((await f.state()).ledger?.amount_refunded).toBe(0);
    f.current.status = 'succeeded';
    expect((await f.send({ status: 'pending' })).status).toBe(200);
    expect((await f.state()).ledger?.amount_refunded).toBe(2500);
    f.current.status = 'failed';
    expect((await f.send({ status: 'succeeded' })).status).toBe(200);
    const failed = await f.state();
    expect(failed.ledger).toMatchObject({ amount_refunded: 0, payment_status: 'paid' });
    expect(failed.refunds[0]?.status).toBe('failed');
    expect((await f.send({ status: 'pending' })).body.outcome).toBe('refund_unchanged');
    expect((await f.state()).events).toHaveLength(failed.events.length);
  });

  it.each([
    { currency: 'USD' },
    { amount: 10001 },
    { amount: 0 },
    { store_id: '00000000-0000-4000-8000-000000000000' },
    { refund_id: '00000000-0000-4000-8000-000000000000' },
  ])('rejects invalid binding or amounts without committing a receipt: %j', async (change) => {
    const f = await fixture();
    Object.assign(f.current, change);
    const id = `evt_${crypto.randomUUID()}`;
    expect((await f.send({}, id)).status).toBe(400);
    const [receipt] =
      await sql`select event_id from sellbase.processed_webhooks where provider = 'stripe' and event_id = ${id}`;
    expect(receipt).toBeUndefined();
    expect((await f.state()).ledger?.amount_refunded).toBe(0);
    expect((await f.state()).refunds).toHaveLength(0);
  });

  it('does not use metadata to refund another store payment', async () => {
    const f = await fixture();
    const other = await fixture();
    f.current.provider_payment_id = other.current.provider_payment_id;
    f.current.payment_store_id = other.store.storeId;
    expect((await f.send()).status).toBe(400);
    expect((await f.state()).refunds).toHaveLength(0);
    expect((await other.state()).refunds).toHaveLength(0);
  });

  it('rolls back the receipt when current provider state cannot be retrieved', async () => {
    const f = await fixture();
    f.retrieve.mockRejectedValueOnce(new Error('sk_test_private buyer@example.test'));
    const id = `evt_${crypto.randomUUID()}`;
    const failed = await f.send({}, id);
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toMatch(/sk_test_private|buyer@example/);
    expect((await f.state()).refunds).toHaveLength(0);
    expect((await f.send({}, id)).status).toBe(200);
    expect((await f.state()).ledger?.amount_refunded).toBe(2500);
  });

  it('retries a Sellbase refund that arrives before its payment and ignores unrelated payments', async () => {
    const f = await fixture();
    await sql`delete from sellbase.payments where id = ${f.paymentId}`;
    const id = `evt_${crypto.randomUUID()}`;
    expect((await f.send({}, id)).status).toBe(500);
    delete f.current.payment_store_id;
    expect(await f.send()).toMatchObject({ status: 200, body: { outcome: 'ignored' } });
    f.current.payment_store_id = f.store.storeId;
    await sql`
      insert into sellbase.payments
        (id, store_id, order_id, provider, provider_payment_id, amount, currency, status)
      values (${f.paymentId}, ${f.store.storeId}, ${f.orderId}, 'stripe',
              ${f.current.provider_payment_id}, 10000, 'MXN', 'succeeded')`;
    expect((await f.send({}, id)).status).toBe(200);
  });

  it('ignores the separately reconciled live-check refund without waiting for an order', async () => {
    const f = await fixture();
    f.current.provider_payment_id = 'pi_live_check';
    f.current.payment_kind = 'live_check';
    expect(await f.send()).toMatchObject({ status: 200, body: { outcome: 'ignored' } });
    expect((await f.state()).refunds).toHaveLength(0);
  });

  it('rejects a stale retrieval after another refund observation commits', async () => {
    const f = await fixture();
    f.current.status = 'pending';
    expect((await f.send()).status).toBe(200);
    const old = await prepareProviderRefund(
      f.store.deps,
      f.store.storeId,
      'stripe',
      f.store.payments.adapter,
      f.event().data,
    );
    if (!old) throw new Error('Missing prepared refund');
    f.current.status = 'succeeded';
    expect((await f.send()).status).toBe(200);
    await expect(
      sql.begin((tx) => recordProviderRefund(tx, f.store.storeId, 'stripe', old, 'evt_stale')),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect((await f.state()).ledger?.amount_refunded).toBe(2500);
  });

  it.each(['pending', 'failed'] as const)(
    'rejects an old %s observation after a newer unchanged success is accepted',
    async (staleStatus) => {
      const f = await fixture();
      expect((await f.send()).status).toBe(200);
      f.current.status = staleStatus;
      const stale = await prepareProviderRefund(
        f.store.deps,
        f.store.storeId,
        'stripe',
        f.store.payments.adapter,
        f.event().data,
      );
      if (!stale) throw new Error('Missing prepared refund');

      // The fresh provider read confirms the already-recorded success. It must
      // still supersede the older in-flight observation without another effect.
      f.current.status = 'succeeded';
      const before = await f.state();
      expect((await f.send()).body.outcome).toBe('refund_unchanged');
      await expect(
        sql.begin((tx) =>
          recordProviderRefund(tx, f.store.storeId, 'stripe', stale, 'evt_stale_noop'),
        ),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      const after = await f.state();
      expect(after.ledger).toEqual(before.ledger);
      expect(after.refunds).toEqual(before.refunds);
      expect(after.events).toEqual(before.events);
      expect(after.audits).toEqual(before.audits);
    },
  );

  it('reconciles a lost create response through its explicit claim and replays the original request', async () => {
    const f = await fixture();
    const provider = vi
      .spyOn(f.store.payments.adapter, 'refund')
      .mockImplementationOnce(async (input) => {
        if (input.refund_id) f.current.refund_id = input.refund_id;
        if (input.store_id) f.current.store_id = input.store_id;
        if (input.notify_customer !== undefined) f.current.notify_customer = input.notify_customer;
        throw new Error('Response lost after Stripe accepted the refund');
      });
    const key = crypto.randomUUID();
    expect((await f.refund(key)).status).toBe(500);
    expect((await f.state()).refunds[0]?.provider_refund_id).toBeNull();
    expect((await f.send()).status).toBe(200);
    expect((await f.refund(key)).status).toBe(200);
    expect(provider).toHaveBeenCalledTimes(1);
    expect((await f.state()).refunds).toHaveLength(1);
    expect(
      (await f.state()).events.filter((event) => event.type === 'refund.created'),
    ).toHaveLength(1);
  });

  it('does not guess which legacy unbound pending claim matches a Dashboard refund', async () => {
    const f = await fixture();
    await sql`
      insert into sellbase.refunds (store_id, payment_id, amount, reason, status)
      values (${f.store.storeId}, ${f.paymentId}, 2500, 'Uncertain legacy refund', 'pending')`;
    expect((await f.send()).status).toBe(400);
    expect((await f.state()).ledger?.amount_refunded).toBe(0);
    expect((await f.state()).refunds).toHaveLength(1);
  });

  it.each(['pending', 'succeeded', 'failed'] as const)(
    'preserves a webhook %s outcome that arrives before the API create response',
    async (webhookStatus) => {
      const f = await fixture();
      let started!: () => void;
      const began = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish!: (result: RefundResult) => void;
      const response = new Promise<RefundResult>((resolve) => {
        finish = resolve;
      });
      const provider = vi
        .spyOn(f.store.payments.adapter, 'refund')
        .mockImplementationOnce(async (input) => {
          if (input.refund_id) f.current.refund_id = input.refund_id;
          if (input.store_id) f.current.store_id = input.store_id;
          if (input.notify_customer !== undefined)
            f.current.notify_customer = input.notify_customer;
          started();
          return response;
        });
      const request = f.refund();
      await began;
      try {
        f.current.status = webhookStatus;
        expect((await f.send()).status).toBe(200);
      } finally {
        finish({ provider_refund_id: f.current.provider_refund_id, status: 'succeeded' });
      }
      const result = await request;
      expect(result.status).toBe(
        webhookStatus === 'succeeded' ? 200 : webhookStatus === 'pending' ? 409 : 400,
      );
      const state = await f.state();
      expect(state.ledger?.amount_refunded).toBe(webhookStatus === 'succeeded' ? 2500 : 0);
      expect(state.refunds).toHaveLength(1);
      expect(state.refunds[0]?.status).toBe(webhookStatus);
      expect(state.events.filter((event) => event.type === 'refund.created')).toHaveLength(
        webhookStatus === 'succeeded' ? 1 : 0,
      );
      expect(provider).toHaveBeenCalledTimes(1);
    },
  );

  it('serializes different concurrent partial refunds and succeeds when the stale delivery retries', async () => {
    const f = await fixture();
    const first = f.event();
    const second = f.event({ provider_refund_id: `re_${crypto.randomUUID()}` });
    const responses = new Map([
      [first.data.provider_refund_id, { ...first.data }],
      [second.data.provider_refund_id, { ...second.data }],
    ]);
    f.retrieve.mockImplementation(async (id: string) => {
      const value = responses.get(id);
      if (!value) throw new Error('Unknown refund');
      return value;
    });
    const results = await Promise.all([sendWebhook(f.store, first), sendWebhook(f.store, second)]);
    for (const [index, result] of results.entries()) {
      if (result.status === 500) {
        expect((await sendWebhook(f.store, index === 0 ? first : second)).status).toBe(200);
      } else expect(result.status).toBe(200);
    }
    const state = await f.state();
    expect(state.ledger?.amount_refunded).toBe(5000);
    expect(state.refunds).toHaveLength(2);
    expect(state.events.filter((event) => event.type === 'refund.created')).toHaveLength(2);
  });
});

/** Leave the real durable claim pending, as if the provider accepted a lost POST response. */
async function lostCreate(f: Awaited<ReturnType<typeof fixture>>, notify = false) {
  const provider = vi
    .spyOn(f.store.payments.adapter, 'refund')
    .mockImplementationOnce(async (input) => {
      if (!input.refund_id || !input.store_id || !input.operation)
        throw new Error('Missing recoverable refund claim');
      f.current.refund_id = input.refund_id;
      f.current.store_id = input.store_id;
      if (input.notify_customer === undefined) delete f.current.notify_customer;
      else f.current.notify_customer = input.notify_customer;
      throw new Error('Response lost after provider acceptance');
    });
  expect((await f.refund(crypto.randomUUID(), 2500, notify)).status).toBe(500);
  return provider;
}

describe('durable recovery and verified webhook ownership', () => {
  it.each(['success', 'error'] as const)(
    'a verified pending no-op fences a stale worker %s without changing its new retry state',
    async (lateOutcome) => {
      const f = await fixture();
      f.current.status = 'pending';
      const provider = await lostCreate(f);
      expect((await f.send()).status).toBe(200);
      await sql`
        update sellbase.refunds set reconcile_next_attempt_at = now() - interval '1 second'
         where id = ${f.current.refund_id!} and reconciliation_version = 1
           and status = 'pending'`;
      const normalLookup = f.lookup.getMockImplementation()!;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const proceed = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.lookup.mockImplementationOnce(async (input) => {
        const read = await normalLookup(input);
        if (!read) throw new Error('Missing synthetic refund');
        const old = { ...read, status: 'succeeded' as const };
        entered();
        await proceed;
        if (lateOutcome === 'error') throw new Error('Delayed provider lookup error');
        return old;
      });
      const worker = reconcileRefunds(f.store.deps, { storeId: f.store.storeId });
      try {
        await Promise.race([
          started,
          worker.then(() => {
            throw new Error('Worker completed before its provider barrier');
          }),
        ]);
        const [leased] = await sql`
          select reconcile_attempts, reconcile_locked_at from sellbase.refunds
           where id = ${f.current.refund_id!}`;
        expect(leased?.reconcile_attempts).toBe(1);
        expect(leased?.reconcile_locked_at).not.toBeNull();
        const financialBefore = await f.state();
        expect((await f.send()).body.outcome).toBe('refund_unchanged');
        expect(await f.state()).toEqual(financialBefore);
        const [observed] = await sql`
          select * from sellbase.refunds where id = ${f.current.refund_id!}`;
        expect(observed).toMatchObject({
          status: 'pending',
          reconcile_attempts: 1,
          reconcile_locked_at: null,
        });
        release();
        expect(await worker).toEqual({ resolved: 0, pending: 0, skipped: 1 });
        const [after] = await sql`
          select * from sellbase.refunds where id = ${f.current.refund_id!}`;
        expect(after).toEqual(observed);
        expect(await f.state()).toEqual(financialBefore);
        expect(provider).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await Promise.allSettled([worker]);
      }
    },
  );

  it.each([
    { notify: false, metadata: true },
    { notify: true, metadata: undefined },
  ])(
    'retains durable notify=$notify and actor intent despite provider metadata',
    async ({ notify, metadata }) => {
      const f = await fixture();
      await lostCreate(f, notify);
      if (metadata === undefined) delete f.current.notify_customer;
      else f.current.notify_customer = metadata;
      const [claim] = await sql`
      select notify_customer, actor_type, created_by from sellbase.refunds
       where id = ${f.current.refund_id!}`;
      expect(claim).toMatchObject({ notify_customer: notify, actor_type: 'token' });
      expect((await f.send()).status).toBe(200);
      const state = await f.state();
      expect(state.events).toHaveLength(1);
      expect(state.events[0]?.payload.notify).toBe(notify);
      const [timeline] = await sql`
      select actor_type, actor_id from sellbase.order_events
       where order_id = ${f.orderId} and type = 'refund.created'`;
      expect(timeline).toEqual({ actor_type: claim!.actor_type, actor_id: claim!.created_by });
      expect(f.lookup).toHaveBeenCalledTimes(1);
      expect(f.retrieve).not.toHaveBeenCalled();
    },
  );

  it.each(['provider_account_id', 'provider_mode'] as const)(
    'rejects a webhook when the durable %s no longer matches the connected account',
    async (field) => {
      const f = await fixture();
      await lostCreate(f);
      const replacement = field === 'provider_account_id' ? 'acct_OtherSyntheticAccount' : 'live';
      await sql`
        update sellbase.refunds set ${sql(field)} = ${replacement}
         where id = ${f.current.refund_id!} and reconciliation_version = 1`;
      const before = await f.state();
      const eventId = `evt_${crypto.randomUUID()}`;
      expect((await f.send({}, eventId)).status).toBe(500);
      expect(await f.state()).toEqual(before);
      const receipts = await sql`
        select event_id from sellbase.processed_webhooks
         where provider = 'stripe' and event_id = ${eventId}`;
      expect(receipts).toHaveLength(0);
      expect(f.lookup).toHaveBeenCalledTimes(1);
      expect(f.retrieve).not.toHaveBeenCalled();
    },
  );
});
