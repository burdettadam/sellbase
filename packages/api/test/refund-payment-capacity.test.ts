import { DEFAULT_AGENT_SCOPES } from '@sellbase/core';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createTestStore, sendWebhook, sql } from './helpers.js';

/** Build a paid order through issued links, with a provider that enforces each charge's cap. */
async function paidInParts(amounts: number[] = [8000, 4000]) {
  const store = await createTestStore();
  const token = await store.token([...DEFAULT_AGENT_SCOPES, 'refunds:write']);
  const issued: string[] = [];
  const createCheckout = store.payments.adapter.createCheckout;
  vi.spyOn(store.payments.adapter, 'createCheckout').mockImplementation(async (input) => {
    const checkout = await createCheckout(input);
    const providerSessionId = `cs_test_${crypto.randomUUID()}`;
    issued.push(providerSessionId);
    return { ...checkout, provider_session_id: providerSessionId };
  });
  const product = await store.request('POST', '/products', {
    token,
    body: {
      type: 'physical',
      title: 'Refund capacity fixture',
      status: 'active',
      variants: [
        {
          price_amount: amounts.reduce((sum, amount) => sum + amount, 0),
          inventory: { on_hand: 1 },
        },
      ],
    },
  });
  expect(product.status, JSON.stringify(product.body)).toBe(200);
  const variantId = product.body.variants[0].id as string;
  const created = await store.request('POST', '/orders', {
    token,
    body: {
      email: 'buyer@test.dev',
      items: [{ variant_id: variantId, quantity: 1 }],
      payment: { mode: 'link', success_url: 'https://shop.test/thanks' },
      notify_customer: false,
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const orderId = created.body.order.id as string;
  const paymentIds: string[] = [];
  const remaining = new Map<string, number>();
  for (const amount of amounts) {
    const link = await store.request('POST', `/orders/${orderId}/payment-link`, {
      token,
      body: { amount, success_url: 'https://shop.test/thanks' },
    });
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    const paymentId = `pi_${crypto.randomUUID()}`;
    const eventId = `evt_${crypto.randomUUID()}`;
    paymentIds.push(paymentId);
    remaining.set(paymentId, amount);
    const paid = await sendWebhook(store, {
      id: eventId,
      data: {
        type: 'order.balance_paid',
        provider_event_id: eventId,
        order_id: orderId,
        provider_session_id: issued.at(-1),
        provider_payment_id: paymentId,
        method: 'card',
        amount,
        currency: 'MXN',
        raw: {},
      },
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.outcome).toBe('balance_recorded');
  }
  const provider = vi.spyOn(store.payments.adapter, 'refund').mockImplementation(async (input) => {
    const available = remaining.get(input.provider_payment_id);
    if (available === undefined || input.amount > available) {
      throw new Error('Refund exceeds the remaining amount of this provider payment.');
    }
    remaining.set(input.provider_payment_id, available - input.amount);
    return { provider_refund_id: `re_${crypto.randomUUID()}`, status: 'succeeded' };
  });
  const refund = (amount?: number, key = crypto.randomUUID()) =>
    store.request('POST', `/orders/${orderId}/refunds`, {
      token,
      headers: { 'idempotency-key': key },
      body: {
        ...(amount === undefined ? {} : { amount }),
        reason: 'Customer return',
        confirm: true,
        notify_customer: false,
      },
    });
  const detail = async () => (await store.request('GET', `/orders/${orderId}`, { token })).body;
  expect(await detail()).toMatchObject({
    amount_paid: amounts.reduce((sum, amount) => sum + amount, 0),
    amount_refunded: 0,
    payment_status: 'paid',
  });
  return { store, token, orderId, variantId, paymentIds, provider, refund, detail };
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sql.end();
});

describe('refund payment capacity', () => {
  it('uses the smaller payment after the largest payment has been fully refunded', async () => {
    const fixture = await paidInParts();
    expect((await fixture.refund(8000)).status).toBe(200);
    const result = await fixture.refund(4000);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(
      fixture.provider.mock.calls.map(([input]) => [input.provider_payment_id, input.amount]),
    ).toEqual([
      [fixture.paymentIds[0], 8000],
      [fixture.paymentIds[1], 4000],
    ]);
    expect(await fixture.detail()).toMatchObject({
      amount_refunded: 12000,
      payment_status: 'refunded',
    });
  });

  it('subtracts successful refunds but not failed refunds when selecting a payment', async () => {
    const fixture = await paidInParts();
    fixture.provider.mockResolvedValueOnce({ provider_refund_id: 're_declined', status: 'failed' });
    expect((await fixture.refund(2000)).status).toBe(400);
    expect((await fixture.refund(5000)).status).toBe(200);
    const result = await fixture.refund(3500);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(
      fixture.provider.mock.calls.map(([input]) => [input.provider_payment_id, input.amount]),
    ).toEqual([
      [fixture.paymentIds[0], 2000],
      [fixture.paymentIds[0], 5000],
      [fixture.paymentIds[1], 3500],
    ]);
    expect(await fixture.detail()).toMatchObject({
      amount_refunded: 8500,
      payment_status: 'partially_refunded',
    });
  });

  it.each(['refund', 'cancel'] as const)(
    'rejects an unsupported aggregate %s before making a claim or contacting the provider',
    async (action) => {
      const fixture = await paidInParts();
      const result =
        action === 'refund'
          ? await fixture.refund()
          : await fixture.store.request('POST', `/orders/${fixture.orderId}/cancel`, {
              token: fixture.token,
              body: {
                reason: 'Customer return',
                refund: true,
                restock: true,
                confirm: true,
                notify_customer: false,
              },
            });
      expect(result.status, JSON.stringify(result.body)).toBe(400);
      expect(result.body.error).toMatchObject({
        code: 'VALIDATION_ERROR',
        details: { requested_amount: 12000, refundable: 12000, max_payment_refundable: 8000 },
      });
      expect(result.body.error.hint).toContain('separate confirmed requests');
      expect(fixture.provider).not.toHaveBeenCalled();
      expect(await fixture.detail()).toMatchObject({
        status: 'open',
        amount_refunded: 0,
        refunds: [],
      });
      expect(
        await sql`
        select r.id from sellbase.refunds r join sellbase.payments p on p.id = r.payment_id
         where p.order_id = ${fixture.orderId}`,
      ).toHaveLength(0);
      expect(
        await sql`
        select type from sellbase.events where entity_id = ${fixture.orderId}
         and type in ('refund.created', 'order.cancelled')`,
      ).toHaveLength(0);
      const [inventory] = await sql`
        select on_hand, reserved from sellbase.inventory_levels where variant_id = ${fixture.variantId}`;
      expect(inventory).toEqual({ on_hand: 0, reserved: 0 });
    },
  );

  it('breaks equal-capacity ties by payment id and replays without a second provider call', async () => {
    const fixture = await paidInParts([6000, 6000]);
    const [first] = await sql<{ provider_payment_id: string }[]>`
      select provider_payment_id from sellbase.payments where order_id = ${fixture.orderId} order by id`;
    expect(first).toBeDefined();
    const key = crypto.randomUUID();
    const result = await fixture.refund(1000, key);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(fixture.provider).toHaveBeenCalledTimes(1);
    expect(fixture.provider.mock.calls[0]?.[0]).toMatchObject({
      provider_payment_id: first?.provider_payment_id,
      amount: 1000,
    });
    const replay = await fixture.refund(1000, key);
    expect(replay.status).toBe(200);
    expect(replay.body.amount_refunded).toBe(1000);
    expect(fixture.provider).toHaveBeenCalledTimes(1);
  });
});
