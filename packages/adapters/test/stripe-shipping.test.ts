import { describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import type { CreateCheckoutInput, ProviderEvent } from '@sellbase/core';
import { stripePayments } from '../src/index.js';

const input: CreateCheckoutInput = {
  checkout_session_id: 'checkout-shipping',
  store_id: 'store-shipping',
  currency: 'USD',
  amount_total: 2500,
  email: 'buyer@example.test',
  lines: [{ title: 'Earrings', quantity: 1, total_amount: 2500 }],
  shipping_amount: 0,
  success_url: 'https://shop.test/success',
  cancel_url: 'https://shop.test/cart',
  expires_at: new Date('2026-01-01T00:31:00Z'),
  idempotency_key: 'checkout-shipping',
  hosted_shipping: {
    allowed_countries: ['US', 'CA'],
    options: [
      { id: 'standard', label: 'Standard shipping', amount: 0 },
      { id: 'express', label: 'Express shipping', amount: 750 },
    ],
  },
};
const now = new Date('2026-01-01T00:00:00Z');
const checkout = () =>
  Response.json({
    id: 'cs_shipping',
    url: 'https://checkout.stripe.com/c/pay/cs_shipping',
    amount_total: 2500,
  });

describe('Stripe hosted shipping creation', () => {
  it('sends every final-price option including free shipping with its checkout bindings', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(checkout());
    const adapter = stripePayments({
      secretKey: 'sk_test_fixture_only',
      fetch: network,
      now: () => now,
    });
    await adapter.createCheckout(input);
    expect(network).toHaveBeenCalledOnce();
    const [, init] = network.mock.calls[0] ?? [];
    const form = new URLSearchParams(String(init?.body));
    expect(form.get('metadata[sellbase_shipping_mode]')).toBe('stripe_hosted');
    expect(form.get('shipping_address_collection[allowed_countries][0]')).toBe('US');
    expect(form.get('shipping_address_collection[allowed_countries][1]')).toBe('CA');
    expect(form.get('shipping_options[0][shipping_rate_data][fixed_amount][amount]')).toBe('0');
    expect(form.get('shipping_options[1][shipping_rate_data][fixed_amount][amount]')).toBe('750');
    expect(form.get('shipping_options[1][shipping_rate_data][fixed_amount][currency]')).toBe('usd');
    expect(form.get('shipping_options[1][shipping_rate_data][display_name]')).toBe(
      'Express shipping',
    );
    for (const [index, option] of (input.hosted_shipping?.options ?? []).entries()) {
      const prefix = `shipping_options[${index}][shipping_rate_data][metadata]`;
      expect(form.get(`${prefix}[sellbase_store_id]`)).toBe('store-shipping');
      expect(form.get(`${prefix}[sellbase_checkout_session_id]`)).toBe('checkout-shipping');
      expect(form.get(`${prefix}[sellbase_shipping_option_id]`)).toBe(option.id);
    }
    expect(form.has('automatic_tax[enabled]')).toBe(false);
    expect(form.has('allow_promotion_codes')).toBe(false);
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(input.idempotency_key);
  });

  const config = input.hosted_shipping!;
  it.each<{ name: string; patch: Partial<CreateCheckoutInput> }>([
    { name: 'no local checkout', patch: { checkout_session_id: null } },
    { name: 'blank local checkout', patch: { checkout_session_id: ' ' } },
    { name: 'balance checkout', patch: { order_id: 'order-existing' } },
    { name: 'live check', patch: { live_check_id: 'check-existing' } },
    { name: 'no countries', patch: { hosted_shipping: { ...config, allowed_countries: [] } } },
    {
      name: 'invalid country',
      patch: { hosted_shipping: { ...config, allowed_countries: ['usa'] } },
    },
    {
      name: 'duplicate country',
      patch: { hosted_shipping: { ...config, allowed_countries: ['US', 'US'] } },
    },
    { name: 'no options', patch: { hosted_shipping: { ...config, options: [] } } },
    {
      name: 'too many options',
      patch: {
        hosted_shipping: {
          ...config,
          options: Array.from({ length: 6 }, (_, index) => ({
            id: String(index),
            label: 'Shipping',
            amount: 0,
          })),
        },
      },
    },
    {
      name: 'duplicate option IDs',
      patch: {
        hosted_shipping: {
          ...config,
          options: [
            { id: 'same', label: 'A', amount: 0 },
            { id: 'same', label: 'B', amount: 100 },
          ],
        },
      },
    },
    {
      name: 'negative option',
      patch: {
        hosted_shipping: {
          ...config,
          options: [{ id: 'standard', label: 'Shipping', amount: -1 }],
        },
      },
    },
    {
      name: 'fractional option',
      patch: {
        hosted_shipping: {
          ...config,
          options: [{ id: 'standard', label: 'Shipping', amount: 0.5 }],
        },
      },
    },
    {
      name: 'unsafe option',
      patch: {
        hosted_shipping: {
          ...config,
          options: [{ id: 'standard', label: 'Shipping', amount: Number.MAX_SAFE_INTEGER + 1 }],
        },
      },
    },
    { name: 'mismatched initial shipping', patch: { shipping_amount: 500 } },
  ])('rejects $name before contacting Stripe', async ({ patch }) => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(checkout());
    const adapter = stripePayments({
      secretKey: 'sk_test_fixture_only',
      fetch: network,
      now: () => now,
    });
    await expect(adapter.createCheckout({ ...input, ...patch })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(network).not.toHaveBeenCalled();
  });

  it('continues to reject an unexpected initial Checkout total', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 'cs_shipping',
        url: 'https://checkout.stripe.com/c/pay/cs_shipping',
        amount_total: 2600,
      }),
    );
    const adapter = stripePayments({
      secretKey: 'sk_test_fixture_only',
      fetch: network,
      now: () => now,
    });
    await expect(adapter.createCheckout(input)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});

const rate = () => ({
  id: 'shr_bound',
  type: 'fixed_amount',
  active: false,
  fixed_amount: { amount: 0, currency: 'usd' },
  metadata: {
    sellbase_store_id: 'store-shipping',
    sellbase_checkout_session_id: 'checkout-shipping',
    sellbase_shipping_option_id: 'standard',
  },
});

describe('Stripe shipping rate retrieval', () => {
  it('retrieves and validates fixed amount and store/checkout/option binding, even after archival', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json(rate()));
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.retrieveShippingRate?.('shr_bound')).resolves.toEqual({
      provider_rate_id: 'shr_bound',
      amount: 0,
      currency: 'USD',
      store_id: 'store-shipping',
      checkout_session_id: 'checkout-shipping',
      option_id: 'standard',
    });
    const [url, init] = network.mock.calls[0] ?? [];
    expect(url).toBe('https://api.stripe.com/v1/shipping_rates/shr_bound');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('stripe-version')).toBe('2024-06-20');
  });

  it.each([
    { name: 'another rate', value: { ...rate(), id: 'shr_other' } },
    { name: 'unsupported rate type', value: { ...rate(), type: 'variable' } },
    { name: 'missing fixed amount', value: { ...rate(), fixed_amount: null } },
    {
      name: 'negative amount',
      value: { ...rate(), fixed_amount: { amount: -1, currency: 'usd' } },
    },
    { name: 'missing currency', value: { ...rate(), fixed_amount: { amount: 0 } } },
    { name: 'missing metadata', value: { ...rate(), metadata: {} } },
    {
      name: 'missing option binding',
      value: {
        ...rate(),
        metadata: {
          sellbase_store_id: 'store-shipping',
          sellbase_checkout_session_id: 'checkout-shipping',
        },
      },
    },
  ])('rejects $name', async ({ value }) => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json(value));
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.retrieveShippingRate?.('shr_bound')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });
});

function paidObject() {
  return {
    id: 'cs_shipping',
    payment_status: 'paid',
    amount_subtotal: 2500,
    amount_total: 3250,
    currency: 'usd',
    payment_intent: 'pi_shipping',
    client_reference_id: 'checkout-shipping',
    metadata: {
      sellbase_shipping_mode: 'stripe_hosted',
      sellbase_checkout_session_id: 'checkout-shipping',
      sellbase_store_id: 'store-shipping',
    },
    shipping_cost: {
      amount_subtotal: 750,
      amount_total: 750,
      amount_tax: 0,
      shipping_rate: 'shr_express',
    },
    total_details: { amount_shipping: 750, amount_tax: 0, amount_discount: 0 },
    shipping_details: {
      name: 'María del Río',
      address: {
        line1: '123 Example Street',
        line2: null,
        city: 'Los Angeles',
        state: 'CA',
        postal_code: '90001',
        country: 'US',
      },
    },
  };
}

describe('Stripe signed hosted shipping evidence', () => {
  const secret = 'whsec_shipping_fixture';
  const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', now: () => now });
  async function signed(fields: Record<string, unknown> = {}, type = 'checkout.session.completed') {
    const payload = JSON.stringify({
      id: 'evt_shipping',
      type,
      livemode: false,
      data: { object: { ...paidObject(), ...fields } },
    });
    const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret,
      timestamp: Math.floor(now.getTime() / 1000),
      cryptoProvider: Stripe.createSubtleCryptoProvider(),
    });
    return adapter.verifyWebhook(
      new Request('https://shop.test/webhooks/stripe', {
        method: 'POST',
        headers: { 'stripe-signature': signature },
        body: payload,
      }),
      secret,
    );
  }

  it('maps the signed selected option, immutable base amount and complete recipient address', async () => {
    const event = await signed();
    expect(adapter.mapEvent(event)).toMatchObject({
      type: 'checkout.paid',
      amount: 3250,
      shipping: {
        store_id: 'store-shipping',
        checkout_session_id: 'checkout-shipping',
        provider_rate_id: 'shr_express',
        amount: 750,
        line_amount: 2500,
        tax_amount: 0,
        discount_amount: 0,
        address: {
          first_name: 'María del Río',
          line1: '123 Example Street',
          city: 'Los Angeles',
          state: 'CA',
          postal_code: '90001',
          country: 'US',
        },
      },
    });
  });

  it('maps a free option on a zero-value completed checkout', async () => {
    const event = await signed({
      amount_subtotal: 0,
      amount_total: 0,
      payment_status: 'no_payment_required',
      payment_intent: null,
      shipping_cost: {
        amount_subtotal: 0,
        amount_total: 0,
        amount_tax: 0,
        shipping_rate: { id: 'shr_free' },
      },
      total_details: { amount_shipping: 0, amount_tax: 0, amount_discount: 0 },
    });
    expect(adapter.mapEvent(event)).toMatchObject({
      type: 'checkout.paid',
      amount: 0,
      shipping: { provider_rate_id: 'shr_free', amount: 0, line_amount: 0 },
    });
  });

  it.each([
    { name: 'mismatched client reference', fields: { client_reference_id: 'checkout-other' } },
    { name: 'missing client reference', fields: { client_reference_id: null } },
    {
      name: 'missing selected rate',
      fields: { shipping_cost: { ...paidObject().shipping_cost, shipping_rate: null } },
    },
    {
      name: 'wrong provider object',
      fields: { shipping_cost: { ...paidObject().shipping_cost, shipping_rate: 'price_wrong' } },
    },
    { name: 'missing shipping cost', fields: { shipping_cost: null } },
    {
      name: 'negative shipping',
      fields: { shipping_cost: { ...paidObject().shipping_cost, amount_total: -1 } },
    },
    { name: 'fractional base amount', fields: { amount_subtotal: 25.5 } },
    { name: 'unsafe base amount', fields: { amount_subtotal: Number.MAX_SAFE_INTEGER + 1 } },
    { name: 'missing base amount', fields: { amount_subtotal: null } },
    { name: 'missing whole-session totals', fields: { total_details: null } },
    {
      name: 'provider shipping tax',
      fields: { shipping_cost: { ...paidObject().shipping_cost, amount_tax: 1 } },
    },
    {
      name: 'provider session tax',
      fields: { total_details: { ...paidObject().total_details, amount_tax: 1 } },
    },
    {
      name: 'provider discount',
      fields: { total_details: { ...paidObject().total_details, amount_discount: 1 } },
    },
    {
      name: 'inconsistent shipping subtotal',
      fields: { shipping_cost: { ...paidObject().shipping_cost, amount_subtotal: 749 } },
    },
    {
      name: 'inconsistent session shipping',
      fields: { total_details: { ...paidObject().total_details, amount_shipping: 749 } },
    },
    { name: 'missing recipient', fields: { shipping_details: null } },
    {
      name: 'overlong recipient name',
      fields: { shipping_details: { ...paidObject().shipping_details, name: 'x'.repeat(101) } },
    },
    {
      name: 'missing postal code',
      fields: {
        shipping_details: {
          ...paidObject().shipping_details,
          address: {
            ...paidObject().shipping_details.address,
            postal_code: null,
          },
        },
      },
    },
    {
      name: 'missing address line',
      fields: {
        shipping_details: {
          ...paidObject().shipping_details,
          address: {
            ...paidObject().shipping_details.address,
            line1: '',
          },
        },
      },
    },
    {
      name: 'missing checkout metadata despite client reference',
      fields: {
        metadata: {
          sellbase_shipping_mode: 'stripe_hosted',
          sellbase_store_id: 'store-shipping',
        },
      },
    },
    {
      name: 'balance metadata',
      fields: {
        metadata: {
          ...paidObject().metadata,
          sellbase_payment_kind: 'balance',
          sellbase_order_id: 'order-existing',
        },
      },
    },
  ])('rejects signed $name before producing a paid event', async ({ fields }) => {
    const event = await signed(fields);
    expect(() => adapter.mapEvent(event)).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
  });

  it.each([
    ['checkout.session.completed', 'checkout.pending'],
    ['checkout.session.expired', 'checkout.expired'],
    ['checkout.session.async_payment_failed', 'payment.failed'],
  ])('does not require final shipping evidence for %s', async (type, expected) => {
    const event = await signed(
      {
        payment_status: 'unpaid',
        shipping_details: null,
        shipping_cost: null,
        total_details: null,
      },
      type,
    );
    expect(adapter.mapEvent(event)).toMatchObject({ type: expected });
  });

  it('leaves legacy manual events unchanged even without hosted shipping fields', async () => {
    const event = await signed({
      metadata: {
        sellbase_checkout_session_id: 'checkout-shipping',
        sellbase_store_id: 'store-shipping',
      },
      shipping_cost: null,
      shipping_details: null,
      total_details: null,
      amount_subtotal: null,
    });
    const mapped = adapter.mapEvent(event);
    expect(mapped).toMatchObject({ type: 'checkout.paid', amount: 3250 });
    expect(mapped).not.toHaveProperty('shipping');
  });

  it('uses the same shipping evidence for asynchronous success', () => {
    const event: ProviderEvent = {
      id: 'evt_async_shipping',
      type: 'checkout.session.async_payment_succeeded',
      data: { object: paidObject() },
    };
    expect(adapter.mapEvent(event)).toMatchObject({
      type: 'checkout.paid',
      shipping: { provider_rate_id: 'shr_express', amount: 750, line_amount: 2500 },
    });
  });
});
