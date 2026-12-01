import type { RefundLookupInput, RefundOperation, RefundRequest } from '@sellbase/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripePayments } from '../src/index.js';

const TEST_KEY = 'sk_test_synthetic_refund_fixture';
const REFUND_ID = 're_SyntheticRefundA';
const OTHER_REFUND_ID = 're_SyntheticRefundB';
const OPERATION: RefundOperation = Object.freeze({
  refund_id: '00000000-0000-4000-8000-000000000001',
  store_id: '00000000-0000-4000-8000-000000000002',
  order_id: '00000000-0000-4000-8000-000000000003',
  provider_payment_id: 'pi_SyntheticPaymentA',
  amount: 2500,
  currency: 'USD',
  provider_account_id: 'acct_SyntheticAccountA',
  provider_mode: 'test',
});
const UNCONFIRMED = {
  name: 'SellbaseError',
  code: 'INTERNAL_ERROR',
  message: 'The Stripe refund outcome could not be confirmed.',
};
function metadata(overrides: Record<string, string> = {}) {
  return {
    sellbase_refund_version: '1',
    sellbase_refund_id: OPERATION.refund_id,
    sellbase_store_id: OPERATION.store_id,
    sellbase_order_id: OPERATION.order_id,
    ...overrides,
  };
}
function account(overrides: Record<string, unknown> = {}) {
  return {
    id: OPERATION.provider_account_id,
    country: 'US',
    default_currency: 'usd',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    business_profile: { name: 'Synthetic refund fixture' },
    ...overrides,
  };
}
function payment(overrides: Record<string, unknown> = {}) {
  return {
    id: OPERATION.provider_payment_id,
    object: 'payment_intent',
    livemode: false,
    currency: 'usd',
    amount_received: 5000,
    // Historical test_purchase intents do not have a store marker.
    metadata: {
      sellbase_checkout_session_id: 'synthetic-checkout',
      sellbase_test_purchase: 'true',
    },
    ...overrides,
  };
}
function providerRefund(overrides: Record<string, unknown> = {}) {
  // Refund objects have no livemode property.
  return {
    id: REFUND_ID,
    object: 'refund',
    payment_intent: OPERATION.provider_payment_id,
    amount: OPERATION.amount,
    currency: 'usd',
    metadata: metadata(),
    status: 'succeeded',
    ...overrides,
  };
}
function page(data: unknown[], hasMore = false) {
  return { object: 'list', url: '/v1/refunds', has_more: hasMore, data };
}
function refundRequest(overrides: Partial<RefundRequest> = {}): RefundRequest {
  return {
    provider_payment_id: OPERATION.provider_payment_id,
    amount: OPERATION.amount,
    reason: 'Synthetic refund fixture',
    idempotency_key: `refund-${OPERATION.refund_id}`,
    operation: { ...OPERATION },
    ...overrides,
  };
}
function lookupInput(overrides: Partial<RefundLookupInput> = {}): RefundLookupInput {
  return { ...OPERATION, provider_refund_id: REFUND_ID, ...overrides };
}
function fixture(...responses: unknown[]) {
  const queue = [...responses];
  const network = vi.fn<typeof fetch>(async () => {
    if (queue.length === 0) throw new Error('Unexpected request in synthetic Stripe fixture.');
    const response = queue.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  });
  const options = { secretKey: TEST_KEY, fetch: network };
  return { adapter: stripePayments(options), network, options };
}
type Network = ReturnType<typeof fixture>['network'];
function paths(network: Network) {
  return network.mock.calls.map(([input, init]) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.stripe.com');
    return `${init?.method} ${url.pathname}${url.search}`;
  });
}
function expectReadOnly(network: Network) {
  expect(network.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('Unmocked network is forbidden in refund adapter tests.'),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Stripe bound refund creation', () => {
  it('requires account verification on the same adapter instance', async () => {
    const { adapter, network } = fixture(account(), providerRefund());
    const controller = new AbortController();
    await expect(adapter.account!({ signal: controller.signal })).resolves.toMatchObject({
      id: OPERATION.provider_account_id,
      mode: 'test',
    });
    const transportSignal = network.mock.calls[0]?.[1]?.signal;
    expect(transportSignal).toBeInstanceOf(AbortSignal);
    // The SDK combines caller cancellation with its own request-timeout signal.
    controller.abort();
    expect(transportSignal?.aborted).toBe(true);
    const unverified = stripePayments({ secretKey: TEST_KEY, fetch: network });
    await expect(unverified.refund(refundRequest())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(network).toHaveBeenCalledTimes(1);
    await expect(
      adapter.refund(
        refundRequest({
          refund_id: OPERATION.refund_id,
          store_id: OPERATION.store_id,
          notify_customer: false,
        }),
      ),
    ).resolves.toEqual({
      provider_refund_id: REFUND_ID,
      status: 'succeeded',
    });
    expect(paths(network)).toEqual(['GET /v1/account', 'POST /v1/refunds']);
    const init = network.mock.calls[1]?.[1];
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('payment_intent')).toBe(OPERATION.provider_payment_id);
    expect(body.get('amount')).toBe(String(OPERATION.amount));
    expect(body.get('metadata[sellbase_notify_customer]')).toBe('false');
    for (const [key, value] of Object.entries(metadata()))
      expect(body.get(`metadata[${key}]`)).toBe(value);
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(`refund-${OPERATION.refund_id}`);
  });
  it('does not bind an account whose provider ID is invalid', async () => {
    const { adapter, network } = fixture(account({ id: 'invalid-account' }));
    await expect(adapter.account!()).rejects.toBeInstanceOf(Error);
    await expect(adapter.refund(refundRequest())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(paths(network)).toEqual(['GET /v1/account']);
  });
  it('keeps the original secret and mode after the options object changes', async () => {
    const { adapter, network, options } = fixture(
      account(),
      providerRefund(),
      account(),
      payment(),
      providerRefund(),
    );
    await adapter.account!();
    options.secretKey = 'sk_live_synthetic_replacement';
    expect(adapter.mode!()).toBe('test');
    await expect(adapter.refund(refundRequest())).resolves.toEqual({
      provider_refund_id: REFUND_ID,
      status: 'succeeded',
    });
    await expect(adapter.lookupRefund!(lookupInput())).resolves.toEqual({
      provider_refund_id: REFUND_ID,
      status: 'succeeded',
    });
    expect(network).toHaveBeenCalledTimes(5);
    for (const [, init] of network.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${TEST_KEY}`);
      expect(headers.get('stripe-version')).toBe('2024-06-20');
    }
  });
  const invalidRequests: { name: string; changes: Partial<RefundRequest> }[] = [
    {
      name: 'a different account',
      changes: { operation: { ...OPERATION, provider_account_id: 'acct_SyntheticAccountB' } },
    },
    { name: 'a different mode', changes: { operation: { ...OPERATION, provider_mode: 'live' } } },
    { name: 'a different outer payment', changes: { provider_payment_id: 'pi_SyntheticPaymentB' } },
    { name: 'a different outer amount', changes: { amount: OPERATION.amount + 1 } },
    {
      name: 'a different outer refund claim',
      changes: { refund_id: '00000000-0000-4000-8000-000000000099' },
    },
    {
      name: 'a different outer store claim',
      changes: { store_id: '00000000-0000-4000-8000-000000000099' },
    },
    {
      name: 'a different idempotency key',
      changes: { idempotency_key: 'synthetic-incorrect-key' },
    },
  ];
  it.each(invalidRequests)('refuses $name before the refund POST', async ({ changes }) => {
    const { adapter, network } = fixture(account());
    await adapter.account!();
    await expect(adapter.refund(refundRequest(changes))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(paths(network)).toEqual(['GET /v1/account']);
  });
  it.each([
    { name: 'payment', changes: { payment_intent: 'pi_SyntheticPaymentB' } },
    { name: 'amount', changes: { amount: OPERATION.amount + 1 } },
    { name: 'currency', changes: { currency: 'eur' } },
    {
      name: 'operation metadata',
      changes: {
        metadata: metadata({ sellbase_refund_id: '00000000-0000-4000-8000-000000000099' }),
      },
    },
  ])('rejects a successful POST response with a mismatched $name', async ({ changes }) => {
    const { adapter, network } = fixture(account(), providerRefund(changes));
    await adapter.account!();
    await expect(adapter.refund(refundRequest())).rejects.toBeInstanceOf(Error);
    expect(paths(network)).toEqual(['GET /v1/account', 'POST /v1/refunds']);
  });
});

describe('Stripe read-only refund lookup', () => {
  it('retrieves a known refund with exactly three GET requests', async () => {
    const { adapter, network } = fixture(account(), payment(), providerRefund());
    await expect(adapter.lookupRefund!(lookupInput())).resolves.toEqual({
      provider_refund_id: REFUND_ID,
      status: 'succeeded',
    });
    expect(paths(network)).toEqual([
      'GET /v1/account',
      `GET /v1/payment_intents/${OPERATION.provider_payment_id}`,
      `GET /v1/refunds/${REFUND_ID}`,
    ]);
    expectReadOnly(network);
  });
  it('finishes all pages before accepting a matching operation', async () => {
    const { adapter, network } = fixture(
      account(),
      payment(),
      page([providerRefund({ id: 're_UnrelatedA', amount: 100, metadata: {} })], true),
      page([providerRefund()], true),
      page([providerRefund({ id: 're_UnrelatedB', amount: 200, metadata: {} })]),
    );
    await expect(adapter.lookupRefund!(lookupInput({ provider_refund_id: null }))).resolves.toEqual(
      {
        provider_refund_id: REFUND_ID,
        status: 'succeeded',
      },
    );
    expect(network).toHaveBeenCalledTimes(5);
    const listRequests = network.mock.calls.slice(2).map(([url]) => new URL(String(url)));
    expect(listRequests.map((url) => url.searchParams.get('starting_after'))).toEqual([
      null,
      're_UnrelatedA',
      REFUND_ID,
    ]);
    for (const url of listRequests) {
      expect(url.pathname).toBe('/v1/refunds');
      expect(url.searchParams.get('payment_intent')).toBe(OPERATION.provider_payment_id);
      expect(url.searchParams.get('limit')).toBe('100');
    }
    expectReadOnly(network);
  });
  it('rejects duplicate operation markers on different pages', async () => {
    const { adapter, network } = fixture(
      account(),
      payment(),
      page([providerRefund()], true),
      page([providerRefund({ id: OTHER_REFUND_ID })]),
    );
    await expect(
      adapter.lookupRefund!(lookupInput({ provider_refund_id: null })),
    ).rejects.toMatchObject(UNCONFIRMED);
    expect(network).toHaveBeenCalledTimes(4);
    expectReadOnly(network);
  });
  it('rejects an incomplete fifth page even after finding a match', async () => {
    const pages = Array.from({ length: 5 }, (_, index) =>
      page(
        [providerRefund({ id: `re_Page${index}`, metadata: index === 0 ? metadata() : {} })],
        true,
      ),
    );
    const { adapter, network } = fixture(account(), payment(), ...pages);
    await expect(
      adapter.lookupRefund!(lookupInput({ provider_refund_id: null })),
    ).rejects.toMatchObject(UNCONFIRMED);
    expect(network).toHaveBeenCalledTimes(7);
    expectReadOnly(network);
  });
  it.each([
    { name: 'an empty continuing page', secondPage: () => page([], true) },
    { name: 'a repeated provider ID', secondPage: () => page([providerRefund()], true) },
  ])('rejects $name without looping', async ({ secondPage }) => {
    const { adapter, network } = fixture(
      account(),
      payment(),
      page([providerRefund()], true),
      secondPage(),
    );
    await expect(
      adapter.lookupRefund!(lookupInput({ provider_refund_id: null })),
    ).rejects.toMatchObject(UNCONFIRMED);
    expect(network).toHaveBeenCalledTimes(4);
    expectReadOnly(network);
  });
  const wrongIdentities: {
    name: string;
    input?: Partial<RefundLookupInput>;
    account?: Record<string, unknown>;
    payment?: Record<string, unknown>;
    refund?: Record<string, unknown>;
    calls: number;
  }[] = [
    { name: 'credential mode', input: { provider_mode: 'live' }, calls: 0 },
    { name: 'account', account: { id: 'acct_SyntheticAccountB' }, calls: 1 },
    { name: 'PaymentIntent ID', payment: { id: 'pi_SyntheticPaymentB' }, calls: 2 },
    { name: 'PaymentIntent livemode', payment: { livemode: true }, calls: 2 },
    { name: 'PaymentIntent currency', payment: { currency: 'eur' }, calls: 2 },
    { name: 'captured amount', payment: { amount_received: OPERATION.amount - 1 }, calls: 2 },
    { name: 'exact refund ID', refund: { id: OTHER_REFUND_ID }, calls: 3 },
    { name: 'refund payment', refund: { payment_intent: 'pi_SyntheticPaymentB' }, calls: 3 },
    { name: 'refund amount', refund: { amount: OPERATION.amount + 1 }, calls: 3 },
    { name: 'refund currency', refund: { currency: 'eur' }, calls: 3 },
    {
      name: 'refund operation marker',
      refund: {
        metadata: metadata({ sellbase_refund_id: '00000000-0000-4000-8000-000000000099' }),
      },
      calls: 3,
    },
    {
      name: 'store marker',
      refund: { metadata: metadata({ sellbase_store_id: '00000000-0000-4000-8000-000000000099' }) },
      calls: 3,
    },
    {
      name: 'order marker',
      refund: { metadata: metadata({ sellbase_order_id: '00000000-0000-4000-8000-000000000099' }) },
      calls: 3,
    },
    {
      name: 'metadata version',
      refund: { metadata: metadata({ sellbase_refund_version: '2' }) },
      calls: 3,
    },
  ];
  it.each(wrongIdentities)(
    'keeps a mismatched $name unconfirmed',
    async ({
      input,
      account: accountChanges,
      payment: paymentChanges,
      refund: refundChanges,
      calls,
    }) => {
      const { adapter, network } = fixture(
        account(accountChanges),
        payment(paymentChanges),
        providerRefund(refundChanges),
      );
      await expect(adapter.lookupRefund!(lookupInput(input))).rejects.toMatchObject(UNCONFIRMED);
      expect(network).toHaveBeenCalledTimes(calls);
      expectReadOnly(network);
    },
  );
  it.each([
    { status: 'pending', expected: 'pending' },
    { status: 'requires_action', expected: 'pending' },
    { status: null, expected: 'pending' },
    { status: 'failed', expected: 'failed' },
    { status: 'canceled', expected: 'failed' },
  ])('maps the identified provider status $status to $expected', async ({ status, expected }) => {
    const { adapter, network } = fixture(account(), payment(), providerRefund({ status }));
    await expect(adapter.lookupRefund!(lookupInput())).resolves.toEqual({
      provider_refund_id: REFUND_ID,
      status: expected,
    });
    expect(network).toHaveBeenCalledTimes(3);
    expectReadOnly(network);
  });
  it('does not infer identity from a matching payment, amount and currency', async () => {
    const { adapter, network } = fixture(
      account(),
      payment(),
      page([providerRefund({ id: 're_UnrelatedManualRefund', metadata: {} })]),
    );
    await expect(
      adapter.lookupRefund!(lookupInput({ provider_refund_id: null })),
    ).resolves.toBeNull();
    expect(network).toHaveBeenCalledTimes(3);
    expectReadOnly(network);
  });
  const rawDiagnostic = 'SYNTHETIC_RAW_STRIPE_DIAGNOSTIC';
  it.each([
    {
      name: 'account authorization error',
      responses: () => [
        Response.json(
          { error: { message: rawDiagnostic, code: 'synthetic_account_error' } },
          { status: 401 },
        ),
      ],
      calls: 1,
    },
    {
      name: 'missing exact refund',
      responses: () => [
        account(),
        payment(),
        Response.json(
          { error: { message: rawDiagnostic, code: 'resource_missing' } },
          { status: 404 },
        ),
      ],
      calls: 3,
    },
    { name: 'transport exception', responses: () => [new Error(rawDiagnostic)], calls: 1 },
  ])('sanitizes a $name without reporting a failed refund', async ({ responses, calls }) => {
    const { adapter, network } = fixture(...responses());
    const failure = await adapter.lookupRefund!(lookupInput()).then(
      () => {
        throw new Error('Expected the synthetic lookup to reject.');
      },
      (error: unknown) => error,
    );
    expect(failure).toMatchObject(UNCONFIRMED);
    expect(String(failure)).not.toContain(rawDiagnostic);
    expect(JSON.stringify(failure)).not.toContain(rawDiagnostic);
    expect(network).toHaveBeenCalledTimes(calls);
    expectReadOnly(network);
  });
});

describe('Stripe refund deadlines and cancellation', () => {
  it('makes no request for an already-aborted lookup', async () => {
    const { adapter, network } = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(
      adapter.lookupRefund!(lookupInput({ signal: controller.signal })),
    ).rejects.toMatchObject(UNCONFIRMED);
    expect(network).not.toHaveBeenCalled();
  });
  it('bounds a fetch that ignores AbortSignal and starts no later GET', async () => {
    vi.useFakeTimers();
    const late = deferred<Response>();
    const { adapter, network } = fixture();
    network.mockImplementationOnce(() => late.promise);
    const pending = adapter.lookupRefund!(lookupInput());
    const rejected = expect(pending).rejects.toMatchObject(UNCONFIRMED);
    await vi.advanceTimersByTimeAsync(5001);
    await rejected;
    expect(network).toHaveBeenCalledTimes(1);
    expect(network.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    late.resolve(Response.json(account()));
    await vi.advanceTimersByTimeAsync(0);
    expect(paths(network)).toEqual(['GET /v1/account']);
    expectReadOnly(network);
  });
  it('bounds response-body parsing when the transport ignores cancellation', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
        controller.enqueue(encoder.encode('{"id":'));
      },
    });
    const { adapter, network } = fixture(
      new Response(stream, { headers: { 'content-type': 'application/json' } }),
    );
    const pending = adapter.lookupRefund!(lookupInput());
    const rejected = expect(pending).rejects.toMatchObject(UNCONFIRMED);
    await vi.advanceTimersByTimeAsync(5001);
    await rejected;
    expect(network).toHaveBeenCalledTimes(1);
    expect(network.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    body.enqueue(encoder.encode(`"${OPERATION.provider_account_id}"}`));
    body.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(paths(network)).toEqual(['GET /v1/account']);
    expectReadOnly(network);
  });
  it('bounds a bound refund POST without creating another refund', async () => {
    vi.useFakeTimers();
    const late = deferred<Response>();
    const { adapter, network } = fixture(account());
    await adapter.account!();
    network.mockImplementationOnce(() => late.promise);
    const pending = adapter.refund(refundRequest());
    const rejected = expect(pending).rejects.toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(5001);
    await rejected;
    expect(paths(network)).toEqual(['GET /v1/account', 'POST /v1/refunds']);
    expect(network.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    late.resolve(Response.json(providerRefund()));
    await vi.advanceTimersByTimeAsync(0);
    expect(paths(network)).toEqual(['GET /v1/account', 'POST /v1/refunds']);
  });
});
