import { afterAll, describe, expect, it } from 'vitest';
import type {
  CreateCheckoutInput,
  NormalizedPaymentEvent,
  ProviderCheckoutDiscounts,
  TaxSettings,
} from '@sellbase/core';
import { createTestStore, sendWebhook, sql } from './helpers.js';

const shippingSettings = {
  currency: 'USD',
  allowed_countries: ['US'],
  options: [
    { id: 'free', label: 'Free', amount: 0 },
    { id: 'paid', label: 'Delivery', amount: 250 },
  ],
};
const shippingAddress = {
  first_name: 'Discount Buyer',
  line1: '123 Test Way',
  city: 'Test City',
  postal_code: '00000',
  country: 'US',
};

async function fixture(
  options: {
    hosted?: boolean;
    needsShipping?: boolean;
    tax?: TaxSettings;
    lostResponse?: boolean;
  } = {},
) {
  const store = await createTestStore({ shipping: { flat_rate_amount: 250 } });
  const needsShipping = options.needsShipping !== false;
  const hosted = needsShipping && options.hosted !== false;
  const tax = options.tax ?? { mode: 'inclusive', rate_bps: 1600, applies_to_shipping: true };
  await sql`update sellbase.stores set default_currency = 'USD', country = 'US',
    settings = settings || ${sql.json({
      tax,
      checkout: {
        stripe_hosted_shipping: shippingSettings,
        stripe_hosted_discounts: { currency: 'USD' },
      },
    } as never)} where id = ${store.storeId}`;
  const captured: CreateCheckoutInput[] = [];
  const original = store.payments.adapter.createCheckout;
  store.payments.adapter.createCheckout = async (input) => {
    captured.push(input);
    const result = await original(input);
    if (options.lostResponse) throw new Error('Fixture lost creation response');
    return result;
  };
  let discount = 100;
  let selected = 'paid';
  let override: ((value: ProviderCheckoutDiscounts) => ProviderCheckoutDiscounts) | undefined;
  const providerPricing = (): ProviderCheckoutDiscounts => {
    const input = captured[0];
    if (!input?.checkout_session_id || !input.lines[0]?.line_id)
      throw new Error('No captured discount checkout');
    const shipping = needsShipping ? (hosted && selected === 'free' ? 0 : 250) : 0;
    return {
      provider_session_id: `cs_test_${input.checkout_session_id}`,
      store_id: store.storeId,
      checkout_session_id: input.checkout_session_id,
      currency: 'USD',
      line_amount: 1000,
      discount_amount: discount,
      shipping_amount: shipping,
      tax_amount: 0,
      amount: 1000 - discount + shipping,
      discounts:
        discount === 0
          ? []
          : [
              {
                discount_id: 'di_fixture',
                coupon_id: 'coupon_fixture',
                promotion_code_id: 'promo_fixture',
              },
            ],
      lines: [
        {
          provider_line_id: 'li_fixture',
          line_id: input.lines[0].line_id,
          store_id: store.storeId,
          checkout_session_id: input.checkout_session_id,
          currency: 'USD',
          quantity: 1,
          subtotal_amount: 1000,
          discount_amount: discount,
          tax_amount: 0,
          total_amount: 1000 - discount,
        },
      ],
    };
  };
  store.payments.adapter.retrieveCheckoutDiscounts = async () => {
    const value = providerPricing();
    return override ? override(value) : value;
  };
  store.payments.adapter.retrieveShippingRate = async (providerRateId) => ({
    provider_rate_id: providerRateId,
    store_id: store.storeId,
    checkout_session_id: captured[0]?.checkout_session_id ?? '',
    option_id: selected,
    currency: 'USD',
    amount: selected === 'free' ? 0 : 250,
  });
  const token = await store.token();
  const product = await store.request('POST', '/products', {
    token,
    body: {
      type: 'physical',
      title: 'Stripe discount fixture',
      status: 'active',
      currency: 'USD',
      variants: [
        {
          price_amount: 1000,
          inventory: { on_hand: 5, policy: 'deny' },
          physical: {
            weight_g: 100,
            length_cm: 10,
            width_cm: 10,
            height_cm: 1,
            requires_shipping: needsShipping,
          },
        },
      ],
    },
  });
  expect(product.status, JSON.stringify(product.body)).toBe(200);
  const cart = await store.request('POST', '/storefront/carts', { body: {} });
  const cartToken = cart.body.token as string;
  const added = await store.request('POST', `/storefront/carts/${cartToken}/items`, {
    body: { variant_id: product.body.variants[0].id, quantity: 1 },
  });
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  const body = {
    cart_token: cartToken,
    email: 'discount@test.dev',
    discount_mode: 'stripe_hosted',
    pay_mode: 'full',
    ...(hosted
      ? { shipping_mode: 'stripe_hosted' }
      : needsShipping
        ? {
            shipping_rate_id: 'manual:flat',
            shipping_address: shippingAddress,
          }
        : {}),
    success_url: 'https://shop.test/thanks',
    cancel_url: 'https://shop.test/cart',
  };
  const paid = (): Extract<NormalizedPaymentEvent, { type: 'checkout.paid' }> => {
    const value = providerPricing();
    return {
      type: 'checkout.paid',
      provider_event_id: 'fixture',
      checkout_session_id: value.checkout_session_id,
      provider_session_id: value.provider_session_id,
      provider_payment_id:
        value.amount === 0 ? value.provider_session_id : `pi_${value.checkout_session_id}`,
      method: 'card',
      amount: value.amount,
      currency: 'USD',
      raw: {},
      discounts: {
        store_id: value.store_id,
        checkout_session_id: value.checkout_session_id,
        line_amount: value.line_amount,
        discount_amount: value.discount_amount,
        shipping_amount: value.shipping_amount,
        tax_amount: 0,
      },
      ...(hosted
        ? {
            shipping: {
              store_id: value.store_id,
              checkout_session_id: value.checkout_session_id,
              provider_rate_id: `shr_${selected}`,
              amount: value.shipping_amount,
              line_amount: 1000,
              tax_amount: 0,
              discount_amount: discount,
              address: shippingAddress,
            },
          }
        : {}),
    };
  };
  const state = async () =>
    (
      await sql<
        {
          orders: number;
          payments: number;
          on_hand: number;
          reserved: number;
        }[]
      >`select (select count(*)::int from sellbase.orders where store_id = ${store.storeId}) as orders,
      (select count(*)::int from sellbase.payments where store_id = ${store.storeId}) as payments,
      on_hand, reserved from sellbase.inventory_levels where store_id = ${store.storeId}`
    )[0];
  return {
    store,
    token,
    cartToken,
    captured,
    paid,
    state,
    start: (extra: Record<string, unknown> = {}) =>
      store.request('POST', '/storefront/checkout', { body: { ...body, ...extra } }),
    view: () => store.request('GET', `/storefront/carts/${cartToken}`),
    setDiscount: (value: number) => {
      discount = value;
    },
    selectFree: () => {
      selected = 'free';
    },
    overridePricing: (value: typeof override) => {
      override = value;
    },
  };
}

afterAll(async () => {
  await sql.end();
});

describe('Stripe discounts and delivery reconcile atomically', () => {
  it('uses actual allocations and changed delivery, freezes tax, and preserves completed snapshots', async () => {
    const f = await fixture();
    expect((await f.store.request('GET', '/storefront/store')).body.checkout.discount_mode).toBe(
      'stripe_hosted',
    );
    expect((await f.view()).body.discount_mode).toBe('stripe_hosted');
    expect((await f.start()).status).toBe(200);
    expect(f.captured[0]).toMatchObject({
      discount_mode: 'stripe_hosted',
      amount_total: 1000,
      lines: [{ line_id: expect.any(String), total_amount: 1000 }],
    });
    // Later tax/config edits cannot change this buyer's reserved prices or tax basis.
    await sql`update sellbase.stores set settings = ${sql.json({
      tax: {
        mode: 'exclusive',
        rate_bps: 3000,
        applies_to_shipping: false,
      },
      checkout: {},
    } as never)} where id = ${f.store.storeId}`;
    const data = f.paid();
    const id = crypto.randomUUID();
    const first = await sendWebhook(f.store, { id, data });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect((await sendWebhook(f.store, { id, data })).body.outcome).toBe('duplicate');
    expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data })).status).toBe(200);
    const [order] = await sql`select subtotal_amount, discount_amount, shipping_amount, tax_amount,
      total_amount, amount_paid, shipping_address, metadata from sellbase.orders where store_id = ${f.store.storeId}`;
    expect(order).toMatchObject({
      subtotal_amount: 1000,
      discount_amount: 100,
      shipping_amount: 250,
      tax_amount: 159,
      total_amount: 1150,
      amount_paid: 1150,
      shipping_address: shippingAddress,
      metadata: {
        shipping_selection: { option_id: 'paid', shipping_tax_amount: 35 },
        stripe_discounts: {
          discount_amount: 100,
          discounts: [{ promotion_code_id: 'promo_fixture' }],
        },
      },
    });
    const items =
      await sql`select unit_price_amount, quantity, discount_amount, tax_amount, total_amount
      from sellbase.order_items where store_id = ${f.store.storeId}`;
    expect(items).toMatchObject([
      {
        unit_price_amount: 1000,
        quantity: 1,
        discount_amount: 100,
        tax_amount: 124,
        total_amount: 900,
      },
    ]);
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
    expect(
      await sql`select id from sellbase.discount_redemptions where store_id = ${f.store.storeId}`,
    ).toHaveLength(0);
    const [session] =
      await sql`select discount_ids from sellbase.checkout_sessions where store_id = ${f.store.storeId}`;
    expect(session?.discount_ids).toEqual([]);
    const conflict = {
      ...data,
      shipping: { ...data.shipping!, address: { ...shippingAddress, line1: 'Changed' } },
    };
    expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data: conflict })).status).toBe(
      400,
    );
    f.overridePricing((value) => ({
      ...value,
      discounts: [{ ...value.discounts[0]!, coupon_id: 'another_coupon' }],
    }));
    expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data })).status).toBe(400);
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
  });

  it('places a zero-cost order with 100% discount and free hosted delivery', async () => {
    const f = await fixture();
    expect((await f.start()).status).toBe(200);
    f.setDiscount(1000);
    f.selectFree();
    const event = { id: crypto.randomUUID(), data: f.paid() };
    const result = await sendWebhook(f.store, event);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect((await sendWebhook(f.store, event)).body.outcome).toBe('duplicate');
    const [order] =
      await sql`select id, total_amount, amount_paid, discount_amount, tax_amount, payment_status,
      shipping_address from sellbase.orders where store_id = ${f.store.storeId}`;
    expect(order).toMatchObject({
      total_amount: 0,
      amount_paid: 0,
      discount_amount: 1000,
      tax_amount: 0,
      payment_status: 'paid',
      shipping_address: shippingAddress,
    });
    const [payment] =
      await sql`select amount, provider_payment_id from sellbase.payments where store_id = ${f.store.storeId}`;
    expect(payment).toMatchObject({ amount: 0, provider_payment_id: f.paid().provider_session_id });
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
    const refundToken = await f.store.token(['refunds:write']);
    const refund = await f.store.request('POST', `/orders/${order?.id}/refunds`, {
      token: refundToken,
      headers: { 'idempotency-key': crypto.randomUUID() },
      body: {
        amount: 1,
        reason: 'Zero-cost refund must be refused',
        notify_customer: false,
        confirm: true,
      },
    });
    expect(refund.status, JSON.stringify(refund.body)).toBe(400);
    expect(refund.body.error.code).toBe('VALIDATION_ERROR');
    expect(f.store.payments.refunds).toHaveLength(0);
    expect(
      await sql`select id from sellbase.refunds where store_id = ${f.store.storeId}`,
    ).toHaveLength(0);
  });

  it.each([false, true])('supports ordinary shipping or no shipping (none=%s)', async (none) => {
    const f = await fixture({ hosted: false, needsShipping: !none });
    expect((await f.start()).status).toBe(200);
    const result = await sendWebhook(f.store, { id: crypto.randomUUID(), data: f.paid() });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const [order] =
      await sql`select total_amount, shipping_amount, shipping_address from sellbase.orders
      where store_id = ${f.store.storeId}`;
    expect(order).toMatchObject({
      total_amount: none ? 900 : 1150,
      shipping_amount: none ? 0 : 250,
      shipping_address: none ? null : shippingAddress,
    });
  });

  it('serializes simultaneous distinct completion events without consuming stock twice', async () => {
    const f = await fixture();
    expect((await f.start()).status).toBe(200);
    const data = f.paid();
    const results = await Promise.all([
      sendWebhook(f.store, { id: crypto.randomUUID(), data }),
      sendWebhook(f.store, { id: crypto.randomUUID(), data }),
    ]);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
  });

  it.each(['allocation', 'binding', 'evidence', 'shipping', 'amount', 'missing'] as const)(
    'rolls back invalid %s and permits a corrected retry of the same event',
    async (kind) => {
      const f = await fixture();
      expect((await f.start()).status).toBe(200);
      const valid = f.paid();
      const invalid = structuredClone(valid);
      if (kind === 'allocation')
        f.overridePricing((value) => ({
          ...value,
          lines: [{ ...value.lines[0]!, total_amount: 901 }],
        }));
      if (kind === 'binding')
        f.overridePricing((value) => ({ ...value, store_id: crypto.randomUUID() }));
      if (kind === 'evidence') invalid.discounts!.discount_amount += 1;
      if (kind === 'shipping') invalid.shipping!.address = { ...shippingAddress, country: 'CA' };
      if (kind === 'amount') invalid.amount += 1;
      if (kind === 'missing') delete invalid.discounts;
      const id = crypto.randomUUID();
      expect((await sendWebhook(f.store, { id, data: invalid })).status).toBe(400);
      expect(await f.state()).toEqual({ orders: 0, payments: 0, on_hand: 5, reserved: 1 });
      expect(
        await sql`select event_id from sellbase.processed_webhooks where event_id = ${id}`,
      ).toHaveLength(0);
      f.overridePricing(undefined);
      expect((await sendWebhook(f.store, { id, data: valid })).status).toBe(200);
      expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
    },
  );

  it('skips provider I/O for a committed duplicate and retries a failed lookup', async () => {
    const f = await fixture();
    expect((await f.start()).status).toBe(200);
    const event = { id: crypto.randomUUID(), data: f.paid() };
    const retrieve = f.store.payments.adapter.retrieveCheckoutDiscounts!;
    f.store.payments.adapter.retrieveCheckoutDiscounts = async () => {
      throw new Error('Fixture provider unavailable');
    };
    expect((await sendWebhook(f.store, event)).status).toBe(500);
    expect(
      await sql`select event_id from sellbase.processed_webhooks where event_id = ${event.id}`,
    ).toHaveLength(0);
    f.store.payments.adapter.retrieveCheckoutDiscounts = retrieve;
    expect((await sendWebhook(f.store, event)).status).toBe(200);
    f.store.payments.adapter.retrieveCheckoutDiscounts = async () => {
      throw new Error('Must not run for a duplicate');
    };
    expect((await sendWebhook(f.store, event)).body.outcome).toBe('duplicate');
  });

  it('recovers an unknown creation outcome from the bound signed completion', async () => {
    const f = await fixture({ lostResponse: true });
    expect((await f.start()).status).toBe(500);
    expect(await f.state()).toEqual({ orders: 0, payments: 0, on_hand: 5, reserved: 1 });
    expect((await sendWebhook(f.store, { id: crypto.randomUUID(), data: f.paid() })).status).toBe(
      200,
    );
    expect(await f.state()).toEqual({ orders: 1, payments: 1, on_hand: 4, reserved: 0 });
  });

  it.each(['tax', 'currency', 'config', 'provider', 'deposit', 'code', 'automatic'] as const)(
    'rejects unsupported %s before reserving stock or creating a Session',
    async (kind) => {
      const f = await fixture();
      let extra: Record<string, unknown> = {};
      if (kind === 'tax')
        await sql`update sellbase.stores set settings = jsonb_set(settings, '{tax,mode}', '"exclusive"') where id = ${f.store.storeId}`;
      if (kind === 'currency')
        await sql`update sellbase.stores set settings = jsonb_set(settings, '{checkout,stripe_hosted_discounts,currency}', '"EUR"') where id = ${f.store.storeId}`;
      if (kind === 'config')
        await sql`update sellbase.stores set settings = settings #- '{checkout,stripe_hosted_discounts}' where id = ${f.store.storeId}`;
      if (kind === 'provider') delete f.store.payments.adapter.retrieveCheckoutDiscounts;
      if (kind === 'deposit') extra = { pay_mode: 'deposit' };
      if (kind === 'code')
        await sql`update sellbase.carts set discount_codes = array['LOCAL'] where token = ${f.cartToken} and store_id = ${f.store.storeId}`;
      if (kind === 'automatic')
        await sql`insert into sellbase.discounts (store_id, code, kind, value) values (${f.store.storeId}, null, 'free_shipping', 0)`;
      if (kind !== 'deposit') expect((await f.view()).body.discount_mode).toBeUndefined();
      const result = await f.start(extra);
      expect(result.status, JSON.stringify(result.body)).toBe(400);
      expect(f.captured).toHaveLength(0);
      expect(await f.state()).toEqual({ orders: 0, payments: 0, on_hand: 5, reserved: 0 });
    },
  );

  it('retains the legacy merchant path when discount_mode is absent', async () => {
    const f = await fixture();
    expect((await f.start({ discount_mode: undefined })).status).toBe(200);
    expect(f.captured[0]?.discount_mode).toBeUndefined();
    expect(f.captured[0]?.lines[0]?.line_id).toBeUndefined();
    const [row] =
      await sql`select totals_snapshot from sellbase.checkout_sessions where store_id = ${f.store.storeId}`;
    expect(row?.totals_snapshot.stripe_hosted_discounts).toBeUndefined();
  });
});
