import { describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { stripePayments } from '../src/index.js';
import { STRIPE_API_VERSION } from '../src/payments/stripe.js';

const refundInput = {
  provider_payment_id: 'pi_sdk_transport',
  amount: 1250,
  reason: 'Customer return — café',
  idempotency_key: 'refund-sdk-transport',
};
const refunded = () => Response.json({ id: 're_sdk_transport', status: 'succeeded' });

describe('Stripe SDK transport', () => {
  it('uses injected Fetch with the pinned API version, auth and mutation key', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(refunded());
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.refund(refundInput)).resolves.toEqual({
      provider_refund_id: 're_sdk_transport',
      status: 'succeeded',
    });

    expect(network).toHaveBeenCalledOnce();
    const [url, init] = network.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    const form = new URLSearchParams(String(init?.body));
    expect(url).toBe('https://api.stripe.com/v1/refunds');
    expect(init?.method).toBe('POST');
    expect(headers.get('authorization')).toBe('Bearer sk_test_fixture_only');
    expect(headers.get('stripe-version')).toBe(STRIPE_API_VERSION);
    expect(headers.get('idempotency-key')).toBe(refundInput.idempotency_key);
    expect(headers.get('content-type')).toContain('application/x-www-form-urlencoded');
    expect(form.get('payment_intent')).toBe(refundInput.provider_payment_id);
    expect(form.get('amount')).toBe('1250');
    expect(form.get('metadata[reason]')).toBe(refundInput.reason);
    expect(form.has('metadata[sellbase_refund_id]')).toBe(false);
    expect(form.has('metadata[sellbase_store_id]')).toBe(false);
    expect(form.has('metadata[sellbase_notify_customer]')).toBe(false);
  });

  it.each([
    [401, 'UNAUTHORIZED', 'StripeAuthenticationError'],
    [400, 'VALIDATION_ERROR', 'StripeInvalidRequestError'],
    [402, 'VALIDATION_ERROR', 'StripeCardError'],
    [403, 'VALIDATION_ERROR', 'StripePermissionError'],
    [404, 'VALIDATION_ERROR', 'StripeInvalidRequestError'],
  ])('preserves actionable HTTP %s errors and their provider cause', async (status, code, type) => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { error: { message: 'Provider rejected the request', code: 'provider_code' } },
          { status: Number(status), headers: { 'request-id': 'req_rejected' } },
        ),
      );
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.refund(refundInput)).rejects.toMatchObject({
      name: 'SellbaseError',
      code,
      details: { stripe_code: 'provider_code', status, request_id: 'req_rejected' },
      cause: {
        type,
        statusCode: status,
        requestId: 'req_rejected',
        code: 'provider_code',
      },
    });
    expect(network).toHaveBeenCalledOnce();
  });

  it.each([
    [429, 'rate_limit', 'StripeRateLimitError'],
    [400, 'rate_limit', 'StripeRateLimitError'],
    [500, 'api_error', 'StripeAPIError'],
    [503, 'api_error', 'StripeAPIError'],
  ])(
    'keeps HTTP %s retryable/unknown and does not retry it automatically',
    async (status, code, type) => {
      const network = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json(
          { error: { message: 'Provider unavailable', code } },
          {
            status: Number(status),
            headers: { 'request-id': 'req_retryable', 'stripe-should-retry': 'true' },
          },
        ),
      );
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
      await expect(adapter.refund(refundInput)).rejects.toMatchObject({
        type,
        statusCode: status,
        requestId: 'req_retryable',
      });
      expect(network).toHaveBeenCalledOnce();
    },
  );

  it('retains a connection failure and its original diagnostic without a generic retry', async () => {
    const failure = new TypeError('fetch failed before a usable response');
    const network = vi.fn<typeof fetch>().mockRejectedValue(failure);
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.refund(refundInput)).rejects.toMatchObject({
      type: 'StripeConnectionError',
      detail: failure,
    });
    expect(network).toHaveBeenCalledOnce();
  });

  it('keeps malformed provider JSON distinct from a validation rejection', async () => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response('not JSON', { headers: { 'request-id': 'req_invalid_json' } }),
      );
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.refund(refundInput)).rejects.toMatchObject({
      type: 'StripeAPIError',
      requestId: 'req_invalid_json',
    });
    expect(network).toHaveBeenCalledOnce();
  });

  it.each(['ECONNRESET', 'EPIPE'])(
    'keeps the explicit key on the SDK single closed-connection retry (%s)',
    async (code) => {
      vi.useFakeTimers();
      try {
        const network = vi
          .fn<typeof fetch>()
          .mockRejectedValueOnce(Object.assign(new Error('connection closed'), { code }))
          .mockResolvedValueOnce(refunded());
        const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
        const result = adapter.refund(refundInput);
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(result).resolves.toMatchObject({ status: 'succeeded' });
        expect(network).toHaveBeenCalledTimes(2);
        for (const [, init] of network.mock.calls) {
          expect(new Headers(init?.headers).get('idempotency-key')).toBe(
            refundInput.idempotency_key,
          );
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('bounds repeated closed-connection failures to the SDK single retry', async () => {
    vi.useFakeTimers();
    try {
      const network = vi
        .fn<typeof fetch>()
        .mockRejectedValue(Object.assign(new Error('connection closed'), { code: 'ECONNRESET' }));
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
      const rejected = expect(adapter.refund(refundInput)).rejects.toBeInstanceOf(
        Stripe.errors.StripeConnectionError,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      expect(network).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the normal SDK request timeout bounded and unknown', async () => {
    vi.useFakeTimers();
    try {
      const network = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error('SDK transport must supply a cancellation signal');
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
      const rejected = expect(adapter.refund(refundInput)).rejects.toMatchObject({
        type: 'StripeConnectionError',
      });
      await vi.advanceTimersByTimeAsync(80_000);
      await rejected;
      expect(network).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Stripe SDK expiration cancellation', () => {
  const input = {
    provider_session_id: 'cs_sdk_expiry',
    checkout_session_id: 'checkout-sdk-expiry',
    store_id: 'store-sdk-expiry',
  };
  const open = () =>
    Response.json({
      id: input.provider_session_id,
      status: 'open',
      payment_status: 'unpaid',
      metadata: {
        sellbase_checkout_session_id: input.checkout_session_id,
        sellbase_store_id: input.store_id,
      },
    });
  function stalledBody(signal: AbortSignal) {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const abort = () => controller.error(signal.reason);
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        },
      }),
    );
  }

  it('shares one five-second deadline across retrieve and expire response bodies', async () => {
    vi.useFakeTimers();
    try {
      const network = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        if (init?.method === 'GET') {
          return new Promise<Response>((resolve) => setTimeout(() => resolve(open()), 3_000));
        }
        if (!init?.signal) throw new Error('Expiry request must have a cancellation signal');
        return stalledBody(init.signal);
      });
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
      const rejected = expect(adapter.expireCheckout?.(input)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(network).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2_000);
      await rejected;
      expect(network.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates caller cancellation after headers and stops the response body read', async () => {
    vi.useFakeTimers();
    try {
      const budget = new AbortController();
      let providerSignal: AbortSignal | undefined;
      const network = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        if (!init?.signal) throw new Error('Expiry request must have a cancellation signal');
        providerSignal = init.signal;
        return stalledBody(init.signal);
      });
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
      const rejected = expect(
        adapter.expireCheckout?.({ ...input, signal: budget.signal }),
      ).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      expect(network).toHaveBeenCalledOnce();
      budget.abort(new Error('Jobs budget exhausted'));
      await rejected;
      expect(providerSignal?.aborted).toBe(true);
      expect(network).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Stripe SDK refund reconciliation wiring', () => {
  const refundId = '00000000-0000-4000-8000-000000000001';
  const storeId = '00000000-0000-4000-8000-000000000002';
  const providerRefund = () => ({
    id: 're_sdk_transport',
    object: 'refund',
    payment_intent: {
      id: refundInput.provider_payment_id,
      metadata: { sellbase_store_id: storeId },
    },
    amount: refundInput.amount,
    currency: 'usd',
    status: 'pending',
    metadata: {
      sellbase_refund_id: refundId,
      sellbase_store_id: storeId,
      sellbase_notify_customer: 'false',
    },
  });

  it.each([true, false])(
    'sends durable claim metadata and notify_customer=%s without changing the mutation key',
    async (notify) => {
      const network = vi.fn<typeof fetch>().mockResolvedValue(refunded());
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
      await adapter.refund({
        ...refundInput,
        refund_id: refundId,
        store_id: storeId,
        notify_customer: notify,
      });
      const [, init] = network.mock.calls[0] ?? [];
      const form = new URLSearchParams(String(init?.body));
      expect(form.get('metadata[sellbase_refund_id]')).toBe(refundId);
      expect(form.get('metadata[sellbase_store_id]')).toBe(storeId);
      expect(form.get('metadata[sellbase_notify_customer]')).toBe(String(notify));
      expect(form.get('metadata[reason]')).toBe(refundInput.reason);
      expect(new Headers(init?.headers).get('idempotency-key')).toBe(refundInput.idempotency_key);
      expect(network).toHaveBeenCalledOnce();
    },
  );

  it('retrieves current refund evidence with expanded payment metadata using GET only', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(Response.json(providerRefund()));
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await expect(adapter.retrieveRefund?.('re_sdk_transport')).resolves.toEqual({
      provider_refund_id: 're_sdk_transport',
      provider_payment_id: refundInput.provider_payment_id,
      amount: refundInput.amount,
      currency: 'USD',
      status: 'pending',
      refund_id: refundId,
      store_id: storeId,
      payment_store_id: storeId,
      notify_customer: false,
    });
    expect(network).toHaveBeenCalledOnce();
    const [rawUrl, init] = network.mock.calls[0] ?? [];
    const url = new URL(String(rawUrl));
    expect(url.origin).toBe('https://api.stripe.com');
    expect(url.pathname).toBe('/v1/refunds/re_sdk_transport');
    expect(url.searchParams.get('expand[0]')).toBe('payment_intent');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('stripe-version')).toBe(STRIPE_API_VERSION);
  });

  it.each(['refund.created', 'refund.updated', 'refund.failed'])(
    'dispatches %s before Checkout validation',
    (type) => {
      const adapter = stripePayments({ secretKey: 'sk_test_fixture_only' });
      expect(
        adapter.mapEvent({
          id: 'evt_sdk_refund',
          type,
          data: {
            object: {
              ...providerRefund(),
              status: type === 'refund.failed' ? 'failed' : 'pending',
            },
          },
        }),
      ).toMatchObject({
        type: 'refund.updated',
        provider_event_id: 'evt_sdk_refund',
        provider_refund_id: 're_sdk_transport',
        status: type === 'refund.failed' ? 'failed' : 'pending',
      });
    },
  );

  it('does not send an unrelated Charges refund through Checkout parsing', () => {
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only' });
    expect(
      adapter.mapEvent({
        id: 'evt_sdk_charge_refund',
        type: 'refund.created',
        data: {
          object: { id: 're_unrelated', object: 'refund', payment_intent: null, metadata: {} },
        },
      }),
    ).toBeNull();
  });

  it('subscribes new webhook endpoints to all three refund events', async () => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ object: 'list', data: [], has_more: false }))
      .mockResolvedValueOnce(Response.json({ id: 'we_sdk_refunds', secret: 'whsec_fixture_only' }));
    const adapter = stripePayments({ secretKey: 'sk_test_fixture_only', fetch: network });
    await adapter.ensureWebhook?.('https://shop.test/webhooks/stripe', { haveSecret: false });
    expect(network).toHaveBeenCalledTimes(2);
    const [, init] = network.mock.calls[1] ?? [];
    const form = new URLSearchParams(String(init?.body));
    const subscribed = [...form.entries()]
      .filter(([key]) => key.startsWith('enabled_events['))
      .map(([, value]) => value);
    expect(subscribed).toEqual([
      'checkout.session.completed',
      'checkout.session.async_payment_succeeded',
      'checkout.session.async_payment_failed',
      'checkout.session.expired',
      'refund.created',
      'refund.updated',
      'refund.failed',
    ]);
    expect(form.get('api_version')).toBe(STRIPE_API_VERSION);
  });
});
