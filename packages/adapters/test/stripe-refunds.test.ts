import type { ProviderEvent } from '@sellbase/core';
import Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import {
  mapStripeRefundEvent,
  stripeRefund,
} from '../src/payments/stripe-refunds.js';
import { stripePayments } from '../src/payments/stripe.js';

const storeId = '11111111-1111-4111-8111-111111111111';
const refundId = '22222222-2222-4222-8222-222222222222';

function refund(overrides: Record<string, unknown> = {}) {
  return {
    id: 're_123',
    object: 'refund',
    payment_intent: 'pi_123',
    amount: 2500,
    currency: 'mxn',
    status: 'succeeded',
    metadata: {},
    ...overrides,
  };
}

function event(object: unknown, type = 'refund.created'): ProviderEvent {
  return { id: 'evt_123', type, data: { object }, livemode: false };
}

describe('Stripe refund normalization', () => {
  it.each(['refund.created', 'refund.updated', 'refund.failed'])(
    'normalizes %s with immutable financial identity',
    (type) => {
      expect(mapStripeRefundEvent(event(refund(), type))).toEqual({
        type: 'refund.updated',
        provider_event_id: 'evt_123',
        provider_refund_id: 're_123',
        provider_payment_id: 'pi_123',
        amount: 2500,
        currency: 'MXN',
        status: 'succeeded',
      });
    },
  );

  it.each([
    ['pending', 'pending'],
    ['requires_action', 'pending'],
    ['succeeded', 'succeeded'],
    ['failed', 'failed'],
    ['canceled', 'failed'],
  ])('normalizes provider state %s to %s', (status, expected) => {
    expect(stripeRefund(refund({ status })).status).toBe(expected);
  });

  it('validates local claim metadata and an expanded payment marker', () => {
    expect(
      stripeRefund(
        refund({
          payment_intent: { id: 'pi_123', metadata: { sellbase_store_id: storeId } },
          metadata: {
            sellbase_refund_id: refundId,
            sellbase_store_id: storeId,
            sellbase_notify_customer: 'false',
          },
        }),
      ),
    ).toMatchObject({
      provider_payment_id: 'pi_123',
      refund_id: refundId,
      store_id: storeId,
      payment_store_id: storeId,
      notify_customer: false,
    });
  });

  it.each([
    { id: 're_123_secret_private' },
    { object: 'charge' },
    { payment_intent: null },
    { payment_intent: 'ch_123' },
    { payment_intent: 'pi_123_secret_private' },
    { amount: 0 },
    { amount: -1 },
    { amount: 1.1 },
    { amount: Number.MAX_SAFE_INTEGER + 1 },
    { currency: 'not-currency' },
    { status: null },
    { status: 'complete' },
    { metadata: { sellbase_refund_id: refundId } },
    { metadata: { sellbase_refund_id: 'not-a-uuid', sellbase_store_id: storeId } },
    { metadata: { sellbase_notify_customer: 'yes' } },
    {
      payment_intent: { id: 'pi_123', metadata: { sellbase_store_id: storeId } },
      metadata: { sellbase_store_id: refundId },
    },
  ])('rejects malformed financial or binding data: %j', (override) => {
    expect(() => stripeRefund(refund(override))).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
  });

  it('retains the expanded live-check marker for the separate verification workflow', () => {
    expect(
      stripeRefund(
        refund({
          payment_intent: {
            id: 'pi_live',
            metadata: { sellbase_store_id: storeId, sellbase_payment_kind: 'live_check' },
          },
        }),
      ),
    ).toMatchObject({ payment_store_id: storeId, payment_kind: 'live_check' });
  });

  it('ignores unrelated event types and legacy Charge refunds without a Sellbase claim', () => {
    expect(mapStripeRefundEvent(event({}, 'charge.refunded'))).toBeNull();
    expect(mapStripeRefundEvent(event(refund({ payment_intent: null })))).toBeNull();
    expect(() =>
      mapStripeRefundEvent(
        event(refund({ payment_intent: null, metadata: { sellbase_store_id: storeId } })),
      ),
    ).toThrow();
  });

  it('normalizes only after real SDK signature verification and makes no API request', async () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const secret = 'whsec_fixture';
    const payload = JSON.stringify({
      id: 'evt_signed',
      object: 'event',
      type: 'refund.updated',
      api_version: '2024-06-20',
      created: Math.floor(now.getTime() / 1000),
      livemode: false,
      data: { object: refund() },
    });
    const header = await Stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret,
      timestamp: Math.floor(now.getTime() / 1000),
      cryptoProvider: Stripe.createSubtleCryptoProvider(),
    });
    const network = vi.fn<typeof fetch>().mockRejectedValue(new Error('No network'));
    const adapter = stripePayments({ secretKey: 'sk_test_unused', fetch: network, now: () => now });
    const verified = await adapter.verifyWebhook(
      new Request('https://fixture.test/webhook', {
        method: 'POST',
        headers: { 'stripe-signature': header },
        body: payload,
      }),
      secret,
    );
    expect(mapStripeRefundEvent(verified)).toMatchObject({
      provider_event_id: 'evt_signed',
      provider_refund_id: 're_123',
      amount: 2500,
    });
    await expect(
      adapter.verifyWebhook(
        new Request('https://fixture.test/webhook', {
          method: 'POST',
          headers: { 'stripe-signature': header },
          body: payload.replace('2500', '2600'),
        }),
        secret,
      ),
    ).rejects.toThrow();
    expect(network).not.toHaveBeenCalled();
  });
});
