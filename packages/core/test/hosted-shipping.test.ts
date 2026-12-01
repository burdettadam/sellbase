import { describe, expect, it } from 'vitest';
import {
  planHostedShipping,
  stripeHostedShippingSettings,
  verifyHostedShipping,
  type CartLineWithCatalog,
  type CheckoutShippingEvidence,
  type ProviderShippingRate,
  type StripeHostedShippingSettings,
} from '../src/index.js';

const line: CartLineWithCatalog = {
  cart_item_id: 'cart-line',
  variant_id: '22222222-2222-4222-8222-222222222222',
  product_id: '11111111-1111-4111-8111-111111111111',
  product_type: 'physical',
  product_status: 'active',
  variant_status: 'active',
  title: 'Fixture',
  variant_title: null,
  sku: null,
  unit_price_amount: 34900,
  currency: 'USD',
  quantity: 1,
  collection_ids: [],
  requires_shipping: true,
  image_url: null,
};
const settings: StripeHostedShippingSettings = {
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

function fixture() {
  const planned = planHostedShipping(
    {
      currency: 'USD',
      lines: [line],
      tax: { mode: 'inclusive', rate_bps: 1600, applies_to_shipping: true },
    },
    settings,
  );
  const rate: ProviderShippingRate = {
    provider_rate_id: 'shr_fixture',
    amount: 19900,
    currency: 'USD',
    store_id: 'store-a',
    checkout_session_id: 'checkout-a',
    option_id: 'express',
  };
  const shipping: CheckoutShippingEvidence = {
    store_id: 'store-a',
    checkout_session_id: 'checkout-a',
    provider_rate_id: rate.provider_rate_id,
    amount: 19900,
    line_amount: 34900,
    tax_amount: 0,
    discount_amount: 0,
    address: shippingAddress,
  };
  return {
    context: planned.context,
    store_id: 'store-a',
    checkout_session_id: 'checkout-a',
    currency: 'USD',
    amount: 54800,
    shipping,
    rate,
  };
}

describe('fixed hosted shipping pricing', () => {
  it.each([
    ['inclusive', true, [44800, 54800, 34900], [9900, 19900, 0]],
    ['inclusive', false, [44800, 54800, 34900], [9900, 19900, 0]],
    ['exclusive', true, [51968, 63568, 40484], [11484, 23084, 0]],
    ['exclusive', false, [50384, 60384, 40484], [9900, 19900, 0]],
  ] as const)(
    'freezes exact %s totals with taxable shipping=%s',
    (mode, applies, totals, charges) => {
      const planned = planHostedShipping(
        {
          currency: 'USD',
          lines: [line],
          tax: { mode, rate_bps: 1600, applies_to_shipping: applies },
        },
        settings,
      );
      expect(planned.context.options.map((option) => option.totals.total_amount)).toEqual(totals);
      expect(planned.provider.options.map((option) => option.amount)).toEqual(charges);
      expect(planned.plan.totals.total_amount).toBe(totals[0]);
      expect(
        planned.context.options.every(
          (option) => option.amount + planned.context.base_amount === option.totals.total_amount,
        ),
      ).toBe(true);
    },
  );

  it('carries aggregate exclusive tax rounding into the fixed delivery charge', () => {
    const planned = planHostedShipping(
      {
        currency: 'USD',
        lines: [{ ...line, unit_price_amount: 1 }],
        tax: { mode: 'exclusive', rate_bps: 1600, applies_to_shipping: true },
      },
      {
        currency: 'USD',
        allowed_countries: ['US'],
        options: [{ id: 'post', label: 'Post', amount: 3 }],
      },
    );
    expect(planned.context.base_amount).toBe(1);
    expect(planned.provider.options[0]?.amount).toBe(4);
    expect(planned.plan.totals.total_amount).toBe(5);
    expect(planned.plan.totals.tax_amount).toBe(1);
  });

  it('applies a free-shipping discount exactly once while preserving its financial snapshot', () => {
    const planned = planHostedShipping(
      {
        currency: 'USD',
        lines: [line],
        discounts: [{ id: 'free-shipping', kind: 'free_shipping', value: 0 }],
        tax: { mode: 'inclusive', rate_bps: 1600, applies_to_shipping: true },
      },
      settings,
    );
    expect(planned.provider.options.map((option) => option.amount)).toEqual([0, 0, 0]);
    expect(planned.context.options.map((option) => option.totals.total_amount)).toEqual([
      34900, 34900, 34900,
    ]);
    expect(planned.context.options[1]?.totals).toMatchObject({
      shipping_amount: 19900,
      shipping_discount_amount: 19900,
      discount_amount: 19900,
      tax_amount: 4814,
    });
  });

  it('requires shipping and limits unique nonnegative fixed options', () => {
    expect(() =>
      planHostedShipping({ currency: 'EUR', lines: [{ ...line, currency: 'EUR' }] }, settings),
    ).toThrow();
    expect(
      stripeHostedShippingSettings.safeParse({ ...settings, allowed_countries: ['CA'] }).success,
    ).toBe(false);
    expect(() =>
      planHostedShipping(
        {
          currency: 'USD',
          lines: [{ ...line, product_type: 'digital', requires_shipping: false }],
        },
        settings,
      ),
    ).toThrow();
    for (const options of [
      [],
      Array.from({ length: 6 }, (_, i) => ({ id: String(i), label: 'Rate', amount: i })),
      [settings.options[0], settings.options[0]],
      [{ id: 'negative', label: 'Rate', amount: -1 }],
    ]) {
      expect(stripeHostedShippingSettings.safeParse({ ...settings, options }).success).toBe(false);
    }
  });
});

describe('verified hosted shipping selection', () => {
  it('accepts a known option and preserves the collected address and exact local totals', () => {
    const verified = verifyHostedShipping(fixture());
    expect(verified.option.totals).toMatchObject({ total_amount: 54800, tax_amount: 7559 });
    expect(verified.address).toEqual(shippingAddress);
    expect(verified.selection).toMatchObject({
      option_id: 'express',
      provider_rate_id: 'shr_fixture',
      amount: 19900,
      shipping_amount: 19900,
      currency: 'USD',
    });
  });

  it.each([
    { store_id: 'other' },
    { checkout_session_id: 'other' },
    { currency: 'EUR' },
    { option_id: 'unknown' },
    { amount: 19901 },
    { provider_rate_id: 'shr_other' },
  ])('rejects an unrelated or changed provider rate %j', (change) => {
    const input = fixture();
    expect(() => verifyHostedShipping({ ...input, rate: { ...input.rate, ...change } })).toThrow();
  });

  it.each([
    { store_id: 'other' },
    { checkout_session_id: 'other' },
    { amount: 19901 },
    { line_amount: 34899 },
    { tax_amount: 1 },
    { discount_amount: 1 },
    { address: { ...shippingAddress, country: 'CA' } },
    { address: { ...shippingAddress, line1: '' } },
  ])('rejects inconsistent signed shipping evidence %j', (change) => {
    const input = fixture();
    expect(() =>
      verifyHostedShipping({ ...input, shipping: { ...input.shipping, ...change } }),
    ).toThrow();
  });

  it('requires complete evidence, exact currency and safe final total', () => {
    const input = fixture();
    expect(() => verifyHostedShipping({ ...input, shipping: undefined })).toThrow();
    expect(() => verifyHostedShipping({ ...input, rate: null })).toThrow();
    expect(() => verifyHostedShipping({ ...input, currency: 'EUR' })).toThrow();
    expect(() => verifyHostedShipping({ ...input, amount: 54801 })).toThrow();
    expect(() => verifyHostedShipping({ ...input, amount: Number.NaN })).toThrow();
  });
});
