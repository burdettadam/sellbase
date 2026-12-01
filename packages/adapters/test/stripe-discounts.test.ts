import { describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import type { CreateCheckoutInput, ProviderEvent } from '@sellbase/core';
import { stripePayments } from '../src/index.js';
import { STRIPE_API_VERSION, STRIPE_DISCOUNT_READ_TIMEOUT_MS } from '../src/payments/stripe.js';
import { stripeProviderCheckoutDiscounts } from '../src/payments/stripe-discounts.js';

const localCheckout = 'checkout-promotion';
const storeId = 'store-promotion';
const providerSession = 'cs_test_promotion';
const now = new Date('2026-01-01T00:00:00Z');
const input: CreateCheckoutInput = {
  checkout_session_id: localCheckout,
  store_id: storeId,
  currency: 'USD',
  amount_total: 3500,
  email: 'buyer@example.test',
  lines: [
    { line_id: 'cart-item-a', title: 'Earrings', quantity: 2, total_amount: 2000 },
    { line_id: 'cart-item-b', title: 'Gift wrap', quantity: 1, total_amount: 1000 },
  ],
  shipping_amount: 500,
  discount_mode: 'stripe_hosted',
  hosted_shipping: {
    allowed_countries: ['US'],
    options: [
      { id: 'standard', label: 'Standard shipping', amount: 500 },
      { id: 'pickup', label: 'Pickup', amount: 0 },
    ],
  },
  success_url: 'https://shop.test/success',
  cancel_url: 'https://shop.test/cart',
  expires_at: new Date('2026-01-01T00:31:00Z'),
  idempotency_key: 'checkout-promotion',
};

function discount() {
  return {
    id: 'di_promotion',
    object: 'discount',
    checkout_session: providerSession,
    coupon: { id: 'SUMMER-2026' },
    promotion_code: 'promo_promotion',
  };
}

function session() {
  return {
    id: providerSession,
    object: 'checkout.session',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    payment_intent: 'pi_promotion',
    client_reference_id: localCheckout,
    metadata: {
      sellbase_discount_mode: 'stripe_hosted',
      sellbase_store_id: storeId,
      sellbase_checkout_session_id: localCheckout,
    },
    amount_subtotal: 3000,
    amount_total: 3200,
    currency: 'usd',
    automatic_tax: { enabled: false },
    currency_conversion: null,
    total_details: {
      amount_discount: 300,
      amount_shipping: 500,
      amount_tax: 0,
      breakdown: { discounts: [{ amount: 300, discount: discount() }], taxes: [] },
    },
    shipping_cost: {
      amount_subtotal: 500,
      amount_total: 500,
      amount_tax: 0,
      shipping_rate: 'shr_promotion',
    },
    shipping_details: {
      name: 'QA Buyer',
      address: {
        line1: '123 Test Street',
        line2: null,
        city: 'San Francisco',
        state: 'CA',
        postal_code: '94103',
        country: 'US',
      },
    },
  };
}

function lines() {
  return [2000, 1000].map((amount, index) => ({
    id: `li_promotion_${index}`,
    object: 'item',
    quantity: 1,
    currency: 'usd',
    amount_subtotal: amount,
    amount_discount: amount / 10,
    amount_tax: 0,
    amount_total: amount - amount / 10,
    price: {
      currency: 'usd',
      unit_amount: amount,
      product: {
        id: `prod_promotion_${index}`,
        object: 'product',
        metadata: {
          sellbase_store_id: storeId,
          sellbase_checkout_session_id: localCheckout,
          sellbase_line_id: index === 0 ? 'cart-item-a' : 'cart-item-b',
        },
      },
    },
    discounts: [{ amount: amount / 10, discount: discount() }],
  }));
}

function event(value: unknown = session(), type = 'checkout.session.completed'): ProviderEvent {
  return { id: 'evt_promotion', type, data: { object: value } };
}
const page = (data: unknown[], has_more = false) => ({ object: 'list', data, has_more });

// Deliberately corrupt one field at the unknown provider boundary, without any casts to SDK DTOs.
function changed(value: unknown, path: string, replacement: unknown): unknown {
  const result = structuredClone(value) as Record<string, unknown>;
  const parts = path.split('.');
  let current = result;
  for (const key of parts.slice(0, -1)) current = current[key] as Record<string, unknown>;
  current[parts.at(-1)!] = replacement;
  return result;
}

describe('Stripe promotion checkout creation', () => {
  it('opts in explicitly and binds each aggregate product while retaining card, shipping and idempotency', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: providerSession,
        amount_total: 3500,
        url: 'https://checkout.stripe.com/c/pay/cs_test_promotion',
      }),
    );
    const adapter = stripePayments({
      secretKey: 'sk_test_fixture_only',
      fetch: network,
      now: () => now,
    });
    await adapter.createCheckout(input);
    expect(network).toHaveBeenCalledOnce();
    const [, init] = network.mock.calls[0] ?? [];
    const form = new URLSearchParams(String(init?.body));
    expect(new Headers(init?.headers).get('stripe-version')).toBe(STRIPE_API_VERSION);
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(input.idempotency_key);
    expect(form.get('allow_promotion_codes')).toBe('true');
    expect(form.get('automatic_tax[enabled]')).toBe('false');
    expect(form.get('payment_method_types[0]')).toBe('card');
    expect(form.get('metadata[sellbase_discount_mode]')).toBe('stripe_hosted');
    expect(form.get('payment_intent_data[metadata][sellbase_discount_mode]')).toBe('stripe_hosted');
    expect(form.get('metadata[sellbase_shipping_mode]')).toBe('stripe_hosted');
    expect(form.get('shipping_options[1][shipping_rate_data][fixed_amount][amount]')).toBe('0');
    expect(form.has('discounts[0][coupon]')).toBe(false);
    for (const [index, line] of input.lines.entries()) {
      const prefix = `line_items[${index}]`;
      expect(form.get(`${prefix}[quantity]`)).toBe('1');
      expect(form.get(`${prefix}[price_data][unit_amount]`)).toBe(String(line.total_amount));
      expect(form.get(`${prefix}[price_data][product_data][metadata][sellbase_line_id]`)).toBe(
        line.line_id,
      );
      expect(form.get(`${prefix}[price_data][product_data][metadata][sellbase_store_id]`)).toBe(
        storeId,
      );
      expect(
        form.get(`${prefix}[price_data][product_data][metadata][sellbase_checkout_session_id]`),
      ).toBe(localCheckout);
    }
    expect(form.get('line_items[0][price_data][product_data][name]')).toBe('Earrings × 2');
    expect(form.has('line_items[2][quantity]')).toBe(false);
  });

  it.each([
    ['missing checkout', 'checkout_session_id', null],
    ['blank store', 'store_id', ' '],
    ['balance payment', 'order_id', 'order-existing'],
    ['live check', 'live_check_id', 'check-existing'],
    ['missing line binding', 'lines.0.line_id', undefined],
    ['duplicate line binding', 'lines.1.line_id', 'cart-item-a'],
    ['negative amount', 'lines.0.total_amount', -1],
    ['fractional amount', 'lines.0.total_amount', 1.2],
    ['unsafe amount', 'lines.0.total_amount', Number.MAX_SAFE_INTEGER + 1],
    ['exclusive tax extra', 'amount_total', 3600],
    ['no lines', 'lines', []],
  ])('rejects %s before contacting Stripe', async (_name, path, replacement) => {
    const network = vi.fn<typeof fetch>();
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(
      adapter.createCheckout(changed(input, String(path), replacement) as CreateCheckoutInput),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(network).not.toHaveBeenCalled();
  });

  it("rejects more than Stripe payment-mode Checkout's 100 lines before making a request", async () => {
    const network = vi.fn<typeof fetch>();
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    const tooMany = {
      ...input,
      amount_total: 601,
      lines: Array.from({ length: 101 }, (_, index) => ({
        line_id: `line-${index}`,
        title: 'Item',
        quantity: 1,
        total_amount: 1,
      })),
    };
    await expect(adapter.createCheckout(tooMany)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(network).not.toHaveBeenCalled();
  });

  it('leaves merchant-calculated checkout without promotion entry or product binding requirements', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: providerSession,
        amount_total: 3500,
        url: 'https://checkout.stripe.com/c/pay/cs_test_promotion',
      }),
    );
    const legacy = { ...input };
    delete legacy.discount_mode;
    const adapter = stripePayments({
      secretKey: 'sk_test_fixture_only',
      fetch: network,
      now: () => now,
    });
    await adapter.createCheckout(legacy);
    const form = new URLSearchParams(String(network.mock.calls[0]?.[1]?.body));
    expect(form.has('allow_promotion_codes')).toBe(false);
    expect(form.has('metadata[sellbase_discount_mode]')).toBe(false);
    expect(form.has('line_items[0][price_data][product_data][metadata][sellbase_line_id]')).toBe(
      false,
    );
  });
});

describe('Stripe signed discount evidence', () => {
  const adapter = stripePayments({ secretKey: 'sk_test_fixture_only' });

  it('maps authenticated gross/discount/shipping fields without inventing line allocations', () => {
    expect(adapter.mapEvent(event())).toMatchObject({
      type: 'checkout.paid',
      amount: 3200,
      currency: 'USD',
      discounts: {
        store_id: storeId,
        checkout_session_id: localCheckout,
        line_amount: 3000,
        discount_amount: 300,
        shipping_amount: 500,
        tax_amount: 0,
      },
    });
  });

  it.each([
    ['wrong client reference', 'client_reference_id', 'foreign-checkout'],
    ['missing store', 'metadata.sellbase_store_id', undefined],
    ['live-check claim', 'metadata.sellbase_live_check_id', 'live-check'],
    ['balance claim', 'metadata.sellbase_payment_kind', 'balance'],
    ['negative discount', 'total_details.amount_discount', -1],
    ['missing discount', 'total_details.amount_discount', undefined],
    ['tax added', 'total_details.amount_tax', 1],
    ['automatic tax', 'automatic_tax.enabled', true],
    ['wrong total', 'amount_total', 3201],
    ['shipping discount', 'shipping_cost.amount_subtotal', 501],
    ['shipping tax', 'shipping_cost.amount_tax', 1],
    ['currency conversion', 'currency_conversion', { source_currency: 'eur' }],
    ['unpaid session', 'payment_status', 'no_payment_required'],
    ['missing payment intent', 'payment_intent', null],
  ])('rejects %s', (_name, path, replacement) => {
    expect(() => adapter.mapEvent(event(changed(session(), String(path), replacement)))).toThrow();
  });

  it('combines fully discounted merchandise with free hosted delivery and no PaymentIntent', () => {
    const value = session();
    const paid = {
      ...value,
      amount_total: 0,
      payment_status: 'no_payment_required',
      payment_intent: null,
      metadata: { ...value.metadata, sellbase_shipping_mode: 'stripe_hosted' },
      shipping_cost: { ...value.shipping_cost, amount_subtotal: 0, amount_total: 0 },
      total_details: { ...value.total_details, amount_discount: 3000, amount_shipping: 0 },
    };
    expect(adapter.mapEvent(event(paid))).toMatchObject({
      type: 'checkout.paid',
      provider_payment_id: providerSession,
      amount: 0,
      discounts: { line_amount: 3000, discount_amount: 3000, shipping_amount: 0 },
      shipping: { amount: 0, line_amount: 3000, discount_amount: 3000, tax_amount: 0 },
    });
  });

  it('preserves pending and expired paths without requiring paid allocation fields', () => {
    const pending = { ...session(), payment_status: 'unpaid', payment_intent: null };
    expect(adapter.mapEvent(event(pending))).toMatchObject({ type: 'checkout.pending' });
    expect(adapter.mapEvent(event(pending, 'checkout.session.expired'))).toMatchObject({
      type: 'checkout.expired',
    });
  });

  it('continues rejecting hosted shipping discounts without the matching promotion opt-in', () => {
    const value = session();
    const metadata = {
      sellbase_shipping_mode: 'stripe_hosted',
      sellbase_store_id: storeId,
      sellbase_checkout_session_id: localCheckout,
    };
    expect(() => adapter.mapEvent(event({ ...value, metadata }))).toThrow();
  });
});

describe('Stripe complete promotion allocation proof', () => {
  it('maps actual allocations and deduplicates the provider discount identity', () => {
    const result = stripeProviderCheckoutDiscounts(session(), lines().reverse(), providerSession);
    expect(result).toMatchObject({
      provider_session_id: providerSession,
      currency: 'USD',
      line_amount: 3000,
      amount: 3200,
      discount_amount: 300,
      discounts: [
        {
          discount_id: 'di_promotion',
          coupon_id: 'SUMMER-2026',
          promotion_code_id: 'promo_promotion',
        },
      ],
    });
    expect(
      result.lines.map((line) => [line.line_id, line.discount_amount, line.total_amount]),
    ).toEqual([
      ['cart-item-b', 100, 900],
      ['cart-item-a', 200, 1800],
    ]);
  });

  it.each([
    ['missing product expansion', '0.price.product', 'prod_unexpanded'],
    ['missing discount expansion', '0.discounts', undefined],
    ['unexpanded discount', '0.discounts.0.discount', 'di_promotion'],
    ['null positive allocation', '0.discounts', null],
    ['newer coupon shape', '0.discounts.0.discount.coupon', undefined],
    ['missing line binding', '0.price.product.metadata.sellbase_line_id', undefined],
    ['foreign store', '0.price.product.metadata.sellbase_store_id', 'foreign-store'],
    [
      'foreign checkout',
      '0.price.product.metadata.sellbase_checkout_session_id',
      'foreign-checkout',
    ],
    ['duplicate local binding', '1.price.product.metadata.sellbase_line_id', 'cart-item-a'],
    ['duplicate provider line', '1.id', 'li_promotion_0'],
    ['wrong line currency', '0.currency', 'eur'],
    ['wrong price currency', '0.price.currency', 'eur'],
    ['provider quantity changed', '0.quantity', 2],
    ['price changed', '0.price.unit_amount', 2001],
    ['negative discount', '0.amount_discount', -1],
    ['excessive discount', '0.amount_discount', 2001],
    ['fractional total', '0.amount_total', 1800.5],
    ['unsafe total', '0.amount_total', Number.MAX_SAFE_INTEGER + 1],
    ['line tax', '0.amount_tax', 1],
    ['net mismatch', '0.amount_total', 1801],
    ['allocation mismatch', '0.discounts.0.amount', 201],
    ['foreign discount session', '0.discounts.0.discount.checkout_session', 'cs_test_foreign'],
    ['different coupon', '0.discounts.0.discount.coupon.id', 'OTHER'],
    ['different promotion', '0.discounts.0.discount.promotion_code', 'promo_foreign'],
    ['unknown discount', '0.discounts.0.discount.id', 'di_foreign'],
  ])('rejects %s', (_name, path, replacement) => {
    const malformed = changed(lines(), String(path), replacement) as unknown[];
    expect(() => stripeProviderCheckoutDiscounts(session(), malformed, providerSession)).toThrow();
  });

  it.each([
    ['wrong Session', 'id', 'cs_test_foreign'],
    ['missing breakdown', 'total_details.breakdown', undefined],
    ['null positive breakdown', 'total_details.breakdown', null],
    ['incomplete breakdown', 'total_details.breakdown.discounts.0.amount', 299],
    [
      'foreign discount Session',
      'total_details.breakdown.discounts.0.discount.checkout_session',
      'cs_test_foreign',
    ],
    ['wrong currency', 'currency', 'eur'],
    ['not complete', 'status', 'open'],
    ['subscription', 'mode', 'subscription'],
  ])('rejects retrieved %s', (_name, path, replacement) => {
    expect(() =>
      stripeProviderCheckoutDiscounts(
        changed(session(), String(path), replacement),
        lines(),
        providerSession,
      ),
    ).toThrow();
  });

  it('rejects an incomplete line list even if the remaining line itself is valid', () => {
    expect(() =>
      stripeProviderCheckoutDiscounts(session(), lines().slice(0, 1), providerSession),
    ).toThrow();
  });

  it('supports opting in without applying a code', () => {
    const value = session();
    const noCode = {
      ...value,
      amount_total: 3500,
      total_details: {
        ...value.total_details,
        amount_discount: 0,
        breakdown: { discounts: [], taxes: [] },
      },
    };
    const noDiscountLines = lines().map((line) => ({
      ...line,
      amount_discount: 0,
      amount_total: line.amount_subtotal,
      discounts: [],
    }));
    expect(stripeProviderCheckoutDiscounts(noCode, noDiscountLines, providerSession)).toMatchObject(
      {
        discount_amount: 0,
        discounts: [],
        amount: 3500,
      },
    );
  });

  it('accepts documented explicit null expansions only when no discount or shipping was charged', () => {
    const value = session();
    const noCode = {
      ...value,
      amount_total: 3000,
      shipping_cost: null,
      total_details: { amount_discount: 0, amount_shipping: null, amount_tax: 0, breakdown: null },
    };
    const noDiscountLines = lines().map((line) => ({
      ...line,
      amount_discount: 0,
      amount_total: line.amount_subtotal,
      discounts: null,
    }));
    expect(stripeProviderCheckoutDiscounts(noCode, noDiscountLines, providerSession)).toMatchObject(
      {
        discount_amount: 0,
        shipping_amount: 0,
        discounts: [],
        amount: 3000,
      },
    );
  });

  it('supports a zero-total order with complete 100% allocations and free shipping', () => {
    const value = session();
    const free = {
      ...value,
      payment_status: 'no_payment_required',
      payment_intent: null,
      amount_total: 0,
      shipping_cost: null,
      total_details: {
        amount_discount: 3000,
        amount_shipping: 0,
        amount_tax: 0,
        breakdown: { discounts: [{ amount: 3000, discount: discount() }], taxes: [] },
      },
    };
    const freeLines = lines().map((line) => ({
      ...line,
      amount_discount: line.amount_subtotal,
      amount_total: 0,
      discounts: [{ amount: line.amount_subtotal, discount: discount() }],
    }));
    expect(stripeProviderCheckoutDiscounts(free, freeLines, providerSession)).toMatchObject({
      amount: 0,
      discount_amount: 3000,
      shipping_amount: 0,
    });
  });

  it('accepts a consistent non-default currency and an expanded promotion reference', () => {
    const value = session();
    const providerDiscount = { ...discount(), promotion_code: { id: 'promo_promotion' } };
    const euro = {
      ...value,
      currency: 'eur',
      total_details: {
        ...value.total_details,
        breakdown: { discounts: [{ amount: 300, discount: providerDiscount }], taxes: [] },
      },
    };
    const euroLines = lines().map((line) => ({
      ...line,
      currency: 'eur',
      price: { ...line.price, currency: 'eur' },
      discounts: [{ amount: line.amount_discount, discount: providerDiscount }],
    }));
    expect(stripeProviderCheckoutDiscounts(euro, euroLines, providerSession)).toMatchObject({
      currency: 'EUR',
      discounts: [{ promotion_code_id: 'promo_promotion' }],
    });
  });
});

describe('Stripe paginated discount transport', () => {
  it('retrieves every page with expansions, pinned version and a stable cursor', async () => {
    const fixtureLines = lines();
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(session()))
      .mockResolvedValueOnce(Response.json(page([fixtureLines[1]], true)))
      .mockResolvedValueOnce(Response.json(page([fixtureLines[0]])));
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    const result = await adapter.retrieveCheckoutDiscounts?.(providerSession);
    expect(result?.lines).toHaveLength(2);
    expect(network).toHaveBeenCalledTimes(3);
    const urls = network.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls[0]?.pathname).toBe(`/v1/checkout/sessions/${providerSession}`);
    expect(urls[0]?.searchParams.get('expand[0]')).toBe('total_details.breakdown');
    for (const url of urls.slice(1)) {
      expect(url.pathname).toBe(`/v1/checkout/sessions/${providerSession}/line_items`);
      expect(url.searchParams.get('limit')).toBe('100');
      expect(url.searchParams.getAll('expand[0]')).toEqual(['data.price.product']);
      expect(url.searchParams.get('expand[1]')).toBe('data.discounts');
    }
    expect(urls[1]?.searchParams.has('starting_after')).toBe(false);
    expect(urls[2]?.searchParams.get('starting_after')).toBe('li_promotion_1');
    for (const [, init] of network.mock.calls) {
      expect(init?.method).toBe('GET');
      expect(new Headers(init?.headers).get('stripe-version')).toBe(STRIPE_API_VERSION);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it.each([
    ['missing pagination flag', { object: 'list', data: lines() }],
    ['empty continuing page', page([], true)],
    ['truncated final page', page(lines().slice(0, 1))],
  ])('rejects %s', async (_name, malformedPage) => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(session()))
      .mockResolvedValueOnce(Response.json(malformedPage));
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.retrieveCheckoutDiscounts?.(providerSession)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(network).toHaveBeenCalledTimes(2);
  });

  it('stops repeated provider lines instead of following an endless cursor', async () => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(session()))
      .mockResolvedValueOnce(Response.json(page([lines()[0]], true)))
      .mockResolvedValueOnce(Response.json(page([lines()[0]], true)));
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.retrieveCheckoutDiscounts?.(providerSession)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(network).toHaveBeenCalledTimes(3);
  });

  it('rejects has_more after the 100-line creation limit without requesting another page', async () => {
    const template = lines()[0]!;
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      ...template,
      id: `li_limit_${index}`,
      price: {
        ...template.price,
        product: {
          ...template.price.product,
          metadata: { ...template.price.product.metadata, sellbase_line_id: `line-${index}` },
        },
      },
    }));
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(session()))
      .mockResolvedValueOnce(Response.json(page(fullPage, true)));
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.retrieveCheckoutDiscounts?.(providerSession)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(network).toHaveBeenCalledTimes(2);
  });

  it('bounds the whole paginated read, including a later page, and preserves unknown transport failure', async () => {
    vi.useFakeTimers();
    try {
      const network = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(session()))
        .mockResolvedValueOnce(Response.json(page([lines()[0]], true)))
        .mockImplementationOnce(async (_url, init) => {
          const signal = init?.signal;
          if (!signal) throw new Error('Missing aggregate abort signal');
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        });
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
      const rejected = expect(
        adapter.retrieveCheckoutDiscounts?.(providerSession),
      ).rejects.toBeInstanceOf(Stripe.errors.StripeConnectionError);
      await vi.advanceTimersByTimeAsync(STRIPE_DISCOUNT_READ_TIMEOUT_MS);
      await rejected;
      expect(network).toHaveBeenCalledTimes(3);
      expect(network.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('also aborts a stalled line-page response body within the aggregate deadline', async () => {
    vi.useFakeTimers();
    try {
      let bodyAborted = false;
      const network = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(session()))
        .mockImplementationOnce(async (_url, init) => {
          const signal = init?.signal;
          if (!signal) throw new Error('Missing aggregate abort signal');
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                signal.addEventListener(
                  'abort',
                  () => {
                    bodyAborted = true;
                    controller.error(signal.reason);
                  },
                  { once: true },
                );
              },
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        });
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
      const rejected = expect(
        adapter.retrieveCheckoutDiscounts?.(providerSession),
      ).rejects.toBeDefined();
      await vi.advanceTimersByTimeAsync(STRIPE_DISCOUNT_READ_TIMEOUT_MS);
      await rejected;
      expect(bodyAborted).toBe(true);
      expect(network).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a rate limit retryable and never substitutes incomplete allocation evidence', async () => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(session()))
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: 'Provider busy', code: 'rate_limit' } },
          { status: 429, headers: { 'request-id': 'req_promotion_retry' } },
        ),
      );
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.retrieveCheckoutDiscounts?.(providerSession)).rejects.toMatchObject({
      type: 'StripeRateLimitError',
      requestId: 'req_promotion_retry',
    });
    expect(network).toHaveBeenCalledTimes(2);
  });
});
