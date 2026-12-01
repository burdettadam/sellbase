import { afterAll, describe, expect, it } from 'vitest';
import { createTestStore, sql } from './helpers.js';

type Tax = { mode: 'inclusive' | 'exclusive'; rate_bps: number; applies_to_shipping: boolean };

async function fixture(
  tax: Tax,
  freeShipping = false,
  productType: 'physical' | 'digital' = 'physical',
) {
  const store = await createTestStore({
    shipping: { flat_rate_amount: 9900, pickup: { enabled: true } },
  });
  await sql`
    update sellbase.stores
       set default_currency = 'USD', settings = jsonb_set(settings, '{tax}', ${sql.json(tax as never)})
     where id = ${store.storeId}`;
  const token = await store.token();
  const product = await store.request('POST', '/products', {
    token,
    body: {
      type: productType,
      title: 'Shipping totals fixture',
      status: 'active',
      variants: [
        {
          price_amount: 34900,
          currency: 'USD',
          ...(productType === 'physical'
            ? {
                inventory: { on_hand: 10 },
                physical: { weight_g: 100, length_cm: 10, width_cm: 10, height_cm: 1 },
              }
            : {}),
        },
      ],
    },
  });
  expect(product.status, JSON.stringify(product.body)).toBe(200);
  const created = await store.request('POST', '/storefront/carts', { body: {} });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const cartToken = created.body.token as string;
  const added = await store.request('POST', `/storefront/carts/${cartToken}/items`, {
    body: { variant_id: product.body.variants[0].id, quantity: 1 },
  });
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  if (freeShipping) {
    await sql`
      insert into sellbase.discounts (store_id, code, kind, value)
      values (${store.storeId}, 'SHIPFREE', 'free_shipping', 0)`;
    const applied = await store.request('POST', `/storefront/carts/${cartToken}/discounts`, {
      body: { code: 'SHIPFREE' },
    });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
  }
  const snapshot = async () =>
    (
      await sql<{ state: unknown }[]>`
        select jsonb_build_object(
          'cart', (select to_jsonb(c) from sellbase.carts c where c.token = ${cartToken}),
          'items', (select coalesce(jsonb_agg(to_jsonb(ci) order by ci.id), '[]'::jsonb)
                      from sellbase.cart_items ci
                     where ci.cart_id = (select id from sellbase.carts where token = ${cartToken})),
          'discounts', (select coalesce(jsonb_agg(to_jsonb(d) order by d.id), '[]'::jsonb)
                          from sellbase.discounts d where d.store_id = ${store.storeId}),
          'inventory', (select coalesce(jsonb_agg(to_jsonb(i) order by i.id), '[]'::jsonb)
                          from sellbase.inventory_levels i where i.store_id = ${store.storeId}),
          'sessions', (select count(*) from sellbase.checkout_sessions where store_id = ${store.storeId}),
          'reservations', (select count(*) from sellbase.inventory_reservations where store_id = ${store.storeId}),
          'orders', (select count(*) from sellbase.orders where store_id = ${store.storeId})
        ) as state`
    )[0]?.state;
  return { store, cartToken, snapshot };
}

afterAll(async () => {
  await sql.end();
});

describe('server totals for cart shipping options', () => {
  const cases = [
    {
      name: 'inclusive shipping tax',
      mode: 'inclusive',
      taxableShipping: true,
      freeShipping: false,
      tax: 6179,
      total: 44800,
      discount: 0,
    },
    {
      name: 'exclusive shipping tax',
      mode: 'exclusive',
      taxableShipping: true,
      freeShipping: false,
      tax: 7168,
      total: 51968,
      discount: 0,
    },
    {
      name: 'inclusive tax excluding shipping',
      mode: 'inclusive',
      taxableShipping: false,
      freeShipping: false,
      tax: 4814,
      total: 44800,
      discount: 0,
    },
    {
      name: 'exclusive tax excluding shipping',
      mode: 'exclusive',
      taxableShipping: false,
      freeShipping: false,
      tax: 5584,
      total: 50384,
      discount: 0,
    },
    {
      name: 'a free-shipping discount',
      mode: 'inclusive',
      taxableShipping: true,
      freeShipping: true,
      tax: 4814,
      total: 34900,
      discount: 9900,
    },
  ] as const;

  it.each(cases)('quotes and checks out matching full totals with $name', async (scenario) => {
    const { store, cartToken, snapshot } = await fixture(
      { mode: scenario.mode, rate_bps: 1600, applies_to_shipping: scenario.taxableShipping },
      scenario.freeShipping,
    );
    const before = await snapshot();
    const quoted = await store.request('POST', `/storefront/carts/${cartToken}/shipping-rates`, {
      body: {},
    });
    expect(quoted.status, JSON.stringify(quoted.body)).toBe(200);
    expect(quoted.body.rates).toHaveLength(2);
    const delivery = quoted.body.rates.find((rate: { id: string }) => rate.id === 'manual:flat');
    const pickup = quoted.body.rates.find((rate: { id: string }) => rate.id === 'manual:pickup');
    const expected = {
      currency: 'USD',
      subtotal_amount: 34900,
      discount_amount: scenario.discount,
      shipping_amount: 9900,
      tax_mode: scenario.mode,
      tax_amount: scenario.tax,
      total_amount: scenario.total,
    };
    expect(delivery?.totals).toEqual(expected);
    // Each option gets its own calculation; pickup must not reuse delivery tax.
    expect(pickup?.totals).toEqual({
      currency: 'USD',
      subtotal_amount: 34900,
      discount_amount: 0,
      shipping_amount: 0,
      tax_mode: scenario.mode,
      tax_amount: scenario.mode === 'inclusive' ? 4814 : 5584,
      total_amount: scenario.mode === 'inclusive' ? 34900 : 40484,
    });
    expect(await snapshot()).toEqual(before);
    expect(store.payments.created).toHaveLength(0);
    expect(store.emails).toHaveLength(0);

    const checkout = await store.request('POST', '/storefront/checkout', {
      body: {
        cart_token: cartToken,
        email: 'shipping-totals@test.dev',
        shipping_rate_id: 'manual:flat',
        shipping_address: {
          line1: '123 Fixture Way',
          city: 'Fixture City',
          postal_code: '00000',
          country: 'US',
        },
        success_url: 'https://shop.test/thanks',
        cancel_url: 'https://shop.test/cart',
      },
    });
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
    const [session] = await sql<{ amount_total: number; totals_snapshot: unknown }[]>`
      select amount_total, totals_snapshot from sellbase.checkout_sessions
       where id = ${checkout.body.checkout_session_id} and store_id = ${store.storeId}`;
    expect(session?.amount_total).toBe(scenario.total);
    expect(session?.totals_snapshot).toMatchObject(expected);
    expect(store.payments.created).toHaveLength(1);
    expect(store.payments.created[0]?.amount_total).toBe(scenario.total);
  });

  it('keeps digital-only carts free of shipping options and quote effects', async () => {
    const { store, cartToken, snapshot } = await fixture(
      { mode: 'inclusive', rate_bps: 1600, applies_to_shipping: true },
      false,
      'digital',
    );
    const before = await snapshot();
    const quoted = await store.request('POST', `/storefront/carts/${cartToken}/shipping-rates`, {
      body: {},
    });
    expect(quoted.status).toBe(200);
    expect(quoted.body).toEqual({ rates: [] });
    expect(await snapshot()).toEqual(before);
    expect(store.payments.created).toHaveLength(0);
  });
});
