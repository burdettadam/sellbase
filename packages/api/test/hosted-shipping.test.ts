import { afterAll, describe, expect, it } from 'vitest';
import type {
  CreateCheckoutInput,
  NormalizedPaymentEvent,
  ProviderShippingRate,
} from '@sellbase/core';
import { createTestStore, sendWebhook, sql } from './helpers.js';

const settings = {
  currency: 'USD',
  allowed_countries: ['US'],
  options: [
    { id: 'standard', label: 'Standard', amount: 9900 },
    { id: 'express', label: 'Express', amount: 19900 },
    { id: 'free', label: 'Free delivery', amount: 0 },
  ],
};
const shippingAddress = {
  first_name: 'QA Buyer',
  line1: '123 Test Way',
  city: 'Test City',
  postal_code: '00000',
  country: 'US',
};

async function fixture(options: { exclusive?: boolean; lostResponse?: boolean } = {}) {
  const store = await createTestStore();
  await sql`
    update sellbase.stores set default_currency = 'USD',
      settings = settings || ${sql.json({
        tax: {
          mode: options.exclusive ? 'exclusive' : 'inclusive',
          rate_bps: 1600,
          applies_to_shipping: true,
        },
        checkout: { stripe_hosted_shipping: settings },
      } as never)}
    where id = ${store.storeId}`;
  const token = await store.token();
  const product = await store.request('POST', '/products', {
    token,
    body: {
      type: 'physical',
      title: 'Hosted shipping fixture',
      status: 'active',
      variants: [
        {
          price_amount: 34900,
          currency: 'USD',
          inventory: { on_hand: 5 },
          physical: { weight_g: 100, length_cm: 10, width_cm: 10, height_cm: 1 },
        },
      ],
    },
  });
  expect(product.status, JSON.stringify(product.body)).toBe(200);
  const cart = await store.request('POST', '/storefront/carts', { body: {} });
  const cartToken = cart.body.token as string;
  expect(
    (
      await store.request('POST', `/storefront/carts/${cartToken}/items`, {
        body: { variant_id: product.body.variants[0].id, quantity: 1 },
      })
    ).status,
  ).toBe(200);
  const captured: CreateCheckoutInput[] = [];
  const original = store.payments.adapter.createCheckout;
  store.payments.adapter.createCheckout = async (input) => {
    captured.push(input);
    const result = await original(input);
    if (options.lostResponse) throw new Error('Fixture lost provider creation response');
    return result;
  };
  let selectedId = 'express';
  let rateOverride: Partial<ProviderShippingRate> = {};
  store.payments.adapter.retrieveShippingRate = async (providerRateId) => ({
    provider_rate_id: providerRateId,
    store_id: store.storeId,
    checkout_session_id: captured[0]?.checkout_session_id ?? '',
    option_id: selectedId,
    currency: 'USD',
    amount: selectedId === 'free' ? 0 : options.exclusive ? 23084 : 19900,
    ...rateOverride,
  });
  const body = {
    cart_token: cartToken,
    email: 'hosted@test.dev',
    shipping_mode: 'stripe_hosted',
    success_url: 'https://shop.test/thanks',
    cancel_url: 'https://shop.test/cart',
  };
  const start = (extra: Record<string, unknown> = {}) =>
    store.request('POST', '/storefront/checkout', { body: { ...body, ...extra } });
  const paid = (): Extract<NormalizedPaymentEvent, { type: 'checkout.paid' }> => {
    const sessionId = captured[0]?.checkout_session_id ?? '';
    const base = options.exclusive ? 40484 : 34900;
    const delivery = selectedId === 'free' ? 0 : options.exclusive ? 23084 : 19900;
    return {
      type: 'checkout.paid',
      provider_event_id: 'fixture',
      checkout_session_id: sessionId,
      provider_session_id: `cs_test_${sessionId}`,
      provider_payment_id: `pi_${sessionId}`,
      method: 'card',
      amount: base + delivery,
      currency: 'USD',
      raw: {},
      shipping: {
        store_id: store.storeId,
        checkout_session_id: sessionId,
        provider_rate_id: `shr_${selectedId}`,
        amount: delivery,
        line_amount: base,
        tax_amount: 0,
        discount_amount: 0,
        address: shippingAddress,
      },
    };
  };
  const state = async () =>
    (
      await sql<{ orders: number; payments: number; on_hand: number; reserved: number }[]>`
    select (select count(*)::int from sellbase.orders where store_id = ${store.storeId}) as orders,
      (select count(*)::int from sellbase.payments where store_id = ${store.storeId}) as payments,
      on_hand, reserved from sellbase.inventory_levels where store_id = ${store.storeId}`
    )[0];
  return {
    store,
    captured,
    start,
    paid,
    state,
    selectFree: () => {
      selectedId = 'free';
    },
    overrideRate: (value: Partial<ProviderShippingRate>) => {
      rateOverride = value;
    },
  };
}

afterAll(async () => {
  await sql.end();
});

describe('hosted shipping transaction', () => {
  it.each([false, true])(
    'reconciles a changed selection and duplicates with exclusive tax=%s',
    async (exclusive) => {
      const f = await fixture({ exclusive });
      const view = await f.store.request('GET', '/storefront/store');
      expect(view.body.checkout.shipping_mode).toBe('stripe_hosted');
      const started = await f.start();
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      expect(f.captured[0]?.hosted_shipping?.options).toHaveLength(3);
      expect(await f.state()).toEqual({ orders: 0, payments: 0, on_hand: 5, reserved: 1 });
      // Later shop edits must not change the immutable checkout alternatives.
      await sql`update sellbase.stores set settings = jsonb_set(settings, '{checkout}', '{}')
      where id = ${f.store.storeId}`;
      const event = f.paid();
      const eventId = crypto.randomUUID();
      expect((await sendWebhook(f.store, { id: eventId, data: event })).body.outcome).toBe(
        'order_placed',
      );
      expect((await sendWebhook(f.store, { id: eventId, data: event })).body.outcome).toBe(
        'duplicate',
      );
      expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data: event })).status).toBe(
        200,
      );
      const [order] = await sql<
        {
          total_amount: number;
          amount_paid: number;
          shipping_amount: number;
          tax_amount: number;
          shipping_address: unknown;
          metadata: Record<string, unknown>;
        }[]
      >`
      select total_amount, amount_paid, shipping_amount, tax_amount, shipping_address, metadata
      from sellbase.orders where store_id = ${f.store.storeId}`;
      expect(order).toMatchObject({
        total_amount: exclusive ? 63568 : 54800,
        amount_paid: exclusive ? 63568 : 54800,
        shipping_amount: 19900,
        tax_amount: exclusive ? 8768 : 7559,
        shipping_address: shippingAddress,
        metadata: { shipping_selection: { option_id: 'express', provider_rate_id: 'shr_express' } },
      });
      expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
      const conflict = {
        ...event,
        shipping: { ...event.shipping!, address: { ...shippingAddress, line1: 'Changed' } },
      };
      expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data: conflict })).status).toBe(
        400,
      );
      const expired = {
        type: 'checkout.expired',
        checkout_session_id: event.checkout_session_id,
        provider_session_id: event.provider_session_id,
      };
      expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data: expired })).status).toBe(
        200,
      );
      expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
    },
  );

  it('persists a valid free shipping selection and its address', async () => {
    const f = await fixture();
    expect((await f.start()).status).toBe(200);
    f.selectFree();
    expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data: f.paid() })).status).toBe(
      200,
    );
    const [order] = await sql`select total_amount, shipping_amount, shipping_address
      from sellbase.orders where store_id = ${f.store.storeId}`;
    expect(order).toMatchObject({
      total_amount: 34900,
      shipping_amount: 0,
      shipping_address: shippingAddress,
    });
  });

  it('serializes concurrent distinct completion events without duplicate consumption', async () => {
    const f = await fixture();
    expect((await f.start()).status).toBe(200);
    const event = f.paid();
    const results = await Promise.all([
      sendWebhook(f.store, { id: crypto.randomUUID(), data: event }),
      sendWebhook(f.store, { id: crypto.randomUUID(), data: event }),
    ]);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
  });

  it('acknowledges a committed duplicate without depending on another provider lookup', async () => {
    const f = await fixture();
    expect((await f.start()).status).toBe(200);
    const event = { id: crypto.randomUUID(), data: f.paid() };
    expect((await sendWebhook(f.store, event)).status).toBe(200);
    let lookups = 0;
    f.store.payments.adapter.retrieveShippingRate = async () => {
      lookups += 1;
      throw new Error('Provider is unavailable after the committed payment');
    };
    expect((await sendWebhook(f.store, event)).body.outcome).toBe('duplicate');
    expect(lookups).toBe(0);
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
  });

  it.each([
    'store',
    'rate',
    'currency',
    'country',
    'address',
    'line',
    'amount',
    'missing',
  ] as const)(
    'rejects mismatched %s evidence with no receipt/order/stock effects',
    async (kind) => {
      const f = await fixture();
      expect((await f.start()).status).toBe(200);
      const event = f.paid();
      if (kind === 'store') f.overrideRate({ store_id: crypto.randomUUID() });
      if (kind === 'rate') f.overrideRate({ option_id: 'not-offered' });
      if (kind === 'currency') event.currency = 'EUR';
      if (kind === 'country') event.shipping!.address = { ...shippingAddress, country: 'CA' };
      if (kind === 'address') event.shipping!.address = { ...shippingAddress, line1: '' };
      if (kind === 'line') event.shipping!.line_amount -= 1;
      if (kind === 'amount') event.amount += 1;
      if (kind === 'missing') delete event.shipping;
      const id = crypto.randomUUID();
      expect((await sendWebhook(f.store, { id, data: event })).status).toBe(400);
      expect(await f.state()).toEqual({ orders: 0, payments: 0, on_hand: 5, reserved: 1 });
      const rows =
        await sql`select event_id from sellbase.processed_webhooks where event_id = ${id}`;
      expect(rows).toHaveLength(0);
    },
  );

  it('recovers a lost creation response from the signed session without releasing its hold', async () => {
    const f = await fixture({ lostResponse: true });
    expect((await f.start()).status).toBe(500);
    expect(await f.state()).toEqual({ orders: 0, payments: 0, on_hand: 5, reserved: 1 });
    expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data: f.paid() })).status).toBe(
      200,
    );
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
  });

  it('retries a rate lookup failure without consuming the event receipt', async () => {
    const f = await fixture();
    expect((await f.start()).status).toBe(200);
    const retrieve = f.store.payments.adapter.retrieveShippingRate!;
    f.store.payments.adapter.retrieveShippingRate = async () => {
      throw new Error('Fixture network failure');
    };
    const event = { id: crypto.randomUUID(), data: f.paid() };
    expect((await sendWebhook(f.store, event)).status).toBe(500);
    expect(await f.state()).toEqual({ orders: 0, payments: 0, on_hand: 5, reserved: 1 });
    f.store.payments.adapter.retrieveShippingRate = retrieve;
    expect((await sendWebhook(f.store, event)).status).toBe(200);
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
  });

  it('keeps merchant checkout compatible when the new request field is omitted', async () => {
    const f = await fixture();
    const result = await f.start({
      shipping_mode: undefined,
      shipping_rate_id: 'manual:flat',
      shipping_address: shippingAddress,
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(f.captured[0]?.hosted_shipping).toBeUndefined();
    expect(f.captured[0]?.amount_total).toBe(44800);
  });

  it('rejects unsupported deposit/configuration before reserving stock', async () => {
    const f = await fixture();
    expect((await f.start({ pay_mode: 'deposit' })).status).toBe(400);
    await sql`update sellbase.stores set settings = jsonb_set(settings, '{checkout}', '{}')
      where id = ${f.store.storeId}`;
    expect((await f.start()).status).toBe(400);
    expect(await f.state()).toEqual({ orders: 0, payments: 0, on_hand: 5, reserved: 0 });
    expect(f.captured).toHaveLength(0);
  });
});
