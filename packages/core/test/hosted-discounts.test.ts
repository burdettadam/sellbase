import { describe, expect, it } from 'vitest';
import {
  canUseHostedDiscounts,
  freezeHostedDiscounts,
  planCheckout,
  planHostedShipping,
  verifyHostedDiscounts,
  verifyHostedShipping,
  type CartLineWithCatalog,
  type ProviderCheckoutDiscounts,
  type TaxSettings,
} from '../src/index.js';

const storeId = '11111111-1111-4111-8111-111111111111';
const checkoutId = '22222222-2222-4222-8222-222222222222';
const tax: TaxSettings = { mode: 'inclusive', rate_bps: 1600, applies_to_shipping: true };
const baseLine: CartLineWithCatalog = {
  cart_item_id: '33333333-3333-4333-8333-333333333333',
  variant_id: '44444444-4444-4444-8444-444444444444',
  product_id: '55555555-5555-4555-8555-555555555555',
  product_type: 'physical',
  product_status: 'active',
  variant_status: 'active',
  title: 'Fixture',
  variant_title: null,
  sku: null,
  unit_price_amount: 1001,
  currency: 'USD',
  quantity: 2,
  collection_ids: [],
  requires_shipping: true,
  image_url: null,
};

function fixture(options: { free?: boolean; tax?: TaxSettings } = {}) {
  const lines = [
    baseLine,
    {
      ...baseLine,
      cart_item_id: '66666666-6666-4666-8666-666666666666',
      variant_id: '77777777-7777-4777-8777-777777777777',
      unit_price_amount: 997,
      quantity: 1,
    },
  ];
  const shipping = options.free ? 0 : 250;
  const plan = planCheckout({
    currency: 'USD',
    lines,
    shipping_amount: shipping,
    tax: options.tax ?? tax,
  });
  const context = freezeHostedDiscounts({ currency: 'USD', lines, plan, tax: options.tax ?? tax });
  const discounts = options.free ? [2002, 997] : [201, 100];
  const provider: ProviderCheckoutDiscounts = {
    provider_session_id: 'cs_test_fixture',
    store_id: storeId,
    checkout_session_id: checkoutId,
    currency: 'USD',
    amount: options.free ? 0 : 2948,
    line_amount: 2999,
    discount_amount: options.free ? 2999 : 301,
    shipping_amount: shipping,
    tax_amount: 0,
    discounts: [
      {
        discount_id: 'di_fixture',
        coupon_id: 'coupon_fixture',
        promotion_code_id: 'promo_fixture',
      },
    ],
    lines: context.lines.map((line, i) => ({
      provider_line_id: `li_${i}`,
      line_id: line.line_id,
      store_id: storeId,
      checkout_session_id: checkoutId,
      currency: 'USD',
      quantity: 1,
      subtotal_amount: line.subtotal_amount,
      discount_amount: discounts[i] ?? 0,
      total_amount: line.subtotal_amount - (discounts[i] ?? 0),
      tax_amount: 0,
    })),
  };
  return {
    context,
    store_id: storeId,
    checkout_session_id: checkoutId,
    provider_session_id: provider.provider_session_id,
    currency: 'USD',
    amount: provider.amount,
    shipping_amount: shipping,
    evidence: {
      store_id: storeId,
      checkout_session_id: checkoutId,
      line_amount: provider.line_amount,
      discount_amount: provider.discount_amount,
      shipping_amount: shipping,
      tax_amount: 0,
    },
    provider,
  };
}

describe('Stripe discount eligibility', () => {
  const eligible = {
    configuredCurrency: 'USD',
    storeCurrency: 'USD',
    cartCurrency: 'USD',
    tax,
    codes: [],
    appliedDiscountCount: 0,
    lineCount: 1,
  };
  it('requires opt-in, matching currencies, supported tax, a bounded cart and no local rules', () => {
    expect(canUseHostedDiscounts(eligible)).toBe(true);
    for (const change of [
      { configuredCurrency: undefined },
      { storeCurrency: 'EUR' },
      { cartCurrency: 'EUR' },
      { codes: ['LOCAL'] },
      { appliedDiscountCount: 1 },
      { lineCount: 0 },
      { lineCount: 101 },
      { tax: { ...tax, mode: 'exclusive' as const } },
    ])
      expect(canUseHostedDiscounts({ ...eligible, ...change })).toBe(false);
    expect(
      canUseHostedDiscounts({ ...eligible, tax: { ...tax, mode: 'exclusive', rate_bps: 0 } }),
    ).toBe(true);
  });

  it('refuses an applied zero-value local free-shipping rule', () => {
    const plan = planCheckout({
      currency: 'USD',
      lines: [baseLine],
      tax,
      discounts: [{ id: 'local-free', kind: 'free_shipping', value: 0 }],
    });
    expect(plan.totals.discount_amount).toBe(0);
    expect(() =>
      freezeHostedDiscounts({ currency: 'USD', lines: [baseLine], tax, plan }),
    ).toThrow();
  });
});

describe('verified Stripe discount allocation', () => {
  it('preserves provider cents, original quantities and inclusive tax across lines and shipping', () => {
    const input = fixture();
    input.provider.lines.reverse(); // Provider ordering is not a local line identity.
    const result = verifyHostedDiscounts(input);
    expect(result.totals).toMatchObject({
      subtotal_amount: 2999,
      line_discount_amount: 301,
      discount_amount: 301,
      shipping_amount: 250,
      shipping_discount_amount: 0,
      total_amount: 2948,
      tax_amount: 407,
      shipping_tax_amount: 34,
      applied_discounts: [],
    });
    expect(result.totals.lines).toMatchObject([
      {
        unit_price_amount: 1001,
        quantity: 2,
        subtotal_amount: 2002,
        discount_amount: 201,
        total_amount: 1801,
        tax_amount: 249,
      },
      {
        unit_price_amount: 997,
        quantity: 1,
        subtotal_amount: 997,
        discount_amount: 100,
        total_amount: 897,
        tax_amount: 124,
      },
    ]);
    expect(result.selected.lines.map((line) => line.line_id)).toEqual(
      input.context.lines.map((line) => line.line_id),
    );
    expect(result.selected.discounts[0]?.promotion_code_id).toBe('promo_fixture');
  });

  it('handles 100% discount and free delivery as a zero-cost paid checkout', () => {
    const result = verifyHostedDiscounts(fixture({ free: true }));
    expect(result.totals).toMatchObject({
      subtotal_amount: 2999,
      discount_amount: 2999,
      total_amount: 0,
      tax_amount: 0,
    });
    expect(result.totals.lines.map((line) => line.total_amount)).toEqual([0, 0]);
  });

  it('supports no redeemed code, inclusive tax excluding shipping and exclusive zero tax', () => {
    const input = fixture({ tax: { ...tax, applies_to_shipping: false } });
    expect(verifyHostedDiscounts(input).totals).toMatchObject({
      tax_amount: 372,
      shipping_tax_amount: 0,
    });
    const zeroTax = fixture({ tax: { mode: 'exclusive', rate_bps: 0, applies_to_shipping: true } });
    zeroTax.provider.discounts = [];
    zeroTax.provider.lines.forEach((line) => {
      line.discount_amount = 0;
      line.total_amount = line.subtotal_amount;
    });
    zeroTax.provider.discount_amount = 0;
    zeroTax.evidence.discount_amount = 0;
    zeroTax.provider.amount = 3249;
    zeroTax.amount = 3249;
    expect(verifyHostedDiscounts(zeroTax).totals).toMatchObject({
      total_amount: 3249,
      discount_amount: 0,
      tax_amount: 0,
    });
  });

  it.each([
    'store',
    'checkout',
    'session',
    'currency',
    'gross',
    'discount',
    'shipping',
    'tax',
    'total',
  ] as const)('rejects inconsistent signed/retrieved %s evidence', (kind) => {
    const input = fixture();
    if (kind === 'store') input.evidence.store_id = crypto.randomUUID();
    if (kind === 'checkout') input.provider.checkout_session_id = crypto.randomUUID();
    if (kind === 'session') input.provider.provider_session_id = 'cs_test_other';
    if (kind === 'currency') input.provider.currency = 'EUR';
    if (kind === 'gross') input.evidence.line_amount += 1;
    if (kind === 'discount') input.evidence.discount_amount += 1;
    if (kind === 'shipping') input.provider.shipping_amount += 1;
    if (kind === 'tax') input.provider.tax_amount = 1;
    if (kind === 'total') input.amount += 1;
    expect(() => verifyHostedDiscounts(input)).toThrow();
  });

  it.each([
    'missing',
    'duplicate',
    'provider-id',
    'binding',
    'quantity',
    'gross',
    'discount',
    'tax',
    'net',
    'frozen',
  ] as const)('rejects invalid %s line proof', (kind) => {
    const input = fixture();
    const first = input.provider.lines[0]!;
    if (kind === 'missing') input.provider.lines.pop();
    if (kind === 'duplicate') input.provider.lines[1] = { ...first, provider_line_id: 'li_other' };
    if (kind === 'provider-id') input.provider.lines[1]!.provider_line_id = first.provider_line_id;
    if (kind === 'binding') first.store_id = crypto.randomUUID();
    if (kind === 'quantity') first.quantity = 2;
    if (kind === 'gross') first.subtotal_amount += 1;
    if (kind === 'discount') first.discount_amount = first.subtotal_amount + 1;
    if (kind === 'tax') first.tax_amount = 1;
    if (kind === 'net') first.total_amount += 1;
    if (kind === 'frozen') input.context.lines[0]!.unit_price_amount += 1;
    expect(() => verifyHostedDiscounts(input)).toThrow();
  });

  it('requires discount identity when any amount was discounted', () => {
    const input = fixture();
    input.provider.discounts = [];
    expect(() => verifyHostedDiscounts(input)).toThrow();
  });

  it('only permits nonzero discounts in shipping verification through the explicit joint input', () => {
    const planned = planHostedShipping(
      { currency: 'USD', lines: [baseLine], tax },
      {
        currency: 'USD',
        allowed_countries: ['US'],
        options: [{ id: 'paid', label: 'Delivery', amount: 250 }],
      },
    );
    const input = {
      context: planned.context,
      store_id: storeId,
      checkout_session_id: checkoutId,
      currency: 'USD',
      amount: 2052,
      rate: {
        provider_rate_id: 'shr_paid',
        store_id: storeId,
        checkout_session_id: checkoutId,
        currency: 'USD',
        amount: 250,
        option_id: 'paid',
      },
      shipping: {
        store_id: storeId,
        checkout_session_id: checkoutId,
        provider_rate_id: 'shr_paid',
        amount: 250,
        line_amount: 2002,
        discount_amount: 200,
        tax_amount: 0,
        address: {
          first_name: 'Buyer',
          line1: '123 Test St',
          city: 'Test',
          postal_code: '00000',
          country: 'US',
        },
      },
    };
    expect(() => verifyHostedShipping(input)).toThrow();
    expect(verifyHostedShipping({ ...input, discount_amount: 200 }).selection.amount).toBe(250);
    expect(() => verifyHostedShipping({ ...input, discount_amount: 201 })).toThrow();
  });
});
