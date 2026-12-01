import { sellbaseError, toErrorResponse } from '@sellbase/core';
import { Hono } from 'hono';
import type { Deps } from './deps.js';
import { fromDbError } from './errors.js';
import { kickJobs } from './jobs.js';
import { completeLiveCheck } from './stripe-live.js';
import { recordCheckoutProviderState } from './checkout-lifecycle.js';
import { recordIssuedOrderPayment } from './order-payment-links.js';
import { prepareHostedShipping, reconcileHostedShipping } from './hosted-shipping.js';
import { prepareHostedDiscounts, reconcileHostedDiscounts } from './hosted-discounts.js';
import { prepareProviderRefund, recordProviderRefund } from './refund-provider-events.js';

/**
 * Payment provider webhooks (SPEC §8 step 3). Signature first, then the event id is
 * recorded in `processed_webhooks` in the same transaction as its effect, so duplicates
 * and retries are no-ops and a crash never leaves half an order. Live-check receipts
 * mark delivery; their separate durable refund claim controls provider I/O and retries.
 */
export function createWebhooksApp(deps: Deps, basePath = '/sellbase-webhooks') {
  const app = new Hono().basePath(basePath);

  app.post('/:provider', async (c) => {
    const provider = c.req.param('provider');
    try {
      // An absent Stripe signature cannot authenticate; reject it before any store or secret lookup.
      // A present header still requires the adapter's full raw-body signature verification below.
      if (provider === 'stripe' && !c.req.raw.headers.get('stripe-signature')?.trim()) {
        throw sellbaseError(
          'UNAUTHORIZED',
          'Invalid webhook signature.',
          'Check that the webhook_secret matches the one in the provider dashboard.',
        );
      }
      const storeId = await deps.storeId();
      const adapter = await deps.payments(storeId);
      const secrets = await deps.secrets(storeId, provider);
      if (!adapter || adapter.id !== provider || !secrets?.webhook_secret) {
        throw sellbaseError(
          'VALIDATION_ERROR',
          `Webhooks for "${provider}" are not configured.`,
          `Connect ${provider} with a webhook_secret: POST /integrations/${provider}/connect.`,
        );
      }
      const event = await adapter.verifyWebhook(c.req.raw, secrets.webhook_secret).catch(() => {
        throw sellbaseError(
          'UNAUTHORIZED',
          'Invalid webhook signature.',
          'Check that the webhook_secret matches the one in the provider dashboard.',
        );
      });
      const normalized = adapter.mapEvent(event);
      // A committed receipt needs no additional provider I/O. Keep the transactional
      // insert below for concurrent first deliveries. Live-check duplicates still
      // revisit their separate durable recovery claim.
      if (
        normalized?.type === 'refund.updated' ||
        (normalized?.type === 'checkout.paid' && (normalized.shipping || normalized.discounts))
      ) {
        const seen = await deps.sql`
          select event_id from sellbase.processed_webhooks
           where provider = ${provider} and event_id = ${event.id}`;
        if (seen.length > 0) return c.json({ received: true, outcome: 'duplicate' });
      }
      const shippingRate =
        normalized?.type === 'checkout.paid'
          ? await prepareHostedShipping(deps, storeId, adapter, normalized)
          : null;
      const refund =
        normalized?.type === 'refund.updated'
          ? await prepareProviderRefund(deps, storeId, provider, adapter, normalized)
          : null;
      const discountPricing =
        normalized?.type === 'checkout.paid'
          ? await prepareHostedDiscounts(deps, storeId, adapter, normalized)
          : null;

      const outcome = await deps.sql.begin(async (tx) => {
        const fresh = await tx`
          insert into sellbase.processed_webhooks (provider, event_id) values (${provider}, ${event.id})
          on conflict do nothing returning event_id`;
        if (fresh.length === 0) return 'duplicate';
        // What the doctor shows: events are arriving, in the mode of the connected key.
        await tx`
          update sellbase.integrations
             set config = config || ${tx.json({ last_webhook_at: deps.now().toISOString(), ...(event.livemode !== undefined ? { last_webhook_livemode: event.livemode } : {}) } as never)}
           where store_id = ${storeId} and provider = ${provider}`;
        if (!normalized) return 'ignored';
        const selectedPricing =
          normalized.type === 'checkout.paid'
            ? await reconcileHostedDiscounts(
                tx,
                storeId,
                provider,
                normalized,
                discountPricing,
                shippingRate,
              )
            : null;
        const selectedShipping =
          normalized.type === 'checkout.paid'
            ? selectedPricing
              ? selectedPricing.shipping
              : await reconcileHostedShipping(tx, storeId, provider, normalized, shippingRate)
            : null;
        if ('checkout_session_id' in normalized) {
          await recordCheckoutProviderState(tx, {
            storeId,
            provider,
            checkout_session_id: normalized.checkout_session_id,
            ...(normalized.provider_session_id
              ? { provider_session_id: normalized.provider_session_id }
              : {}),
            ...(normalized.type === 'checkout.paid'
              ? { payment: { amount: normalized.amount, currency: normalized.currency } }
              : {}),
            status:
              normalized.type === 'checkout.expired'
                ? 'expired'
                : normalized.type === 'payment.failed'
                  ? 'failed'
                  : 'complete',
          });
        }
        switch (normalized.type) {
          case 'refund.updated':
            return refund
              ? recordProviderRefund(tx, storeId, provider, refund, event.id)
              : 'ignored';
          case 'checkout.paid':
            await tx`select sellbase.place_order_from_checkout(${normalized.checkout_session_id}, ${tx.json(
              {
                provider,
                provider_payment_id: normalized.provider_payment_id,
                method: normalized.method,
                amount: normalized.amount,
                currency: normalized.currency,
                raw: normalized.raw,
              } as never,
            )})`;
            if (selectedShipping || selectedPricing?.discounts) {
              await tx`
                update sellbase.orders
                   set metadata = metadata || ${tx.json({
                     ...(selectedShipping ? { shipping_selection: selectedShipping } : {}),
                     ...(selectedPricing?.discounts
                       ? { stripe_discounts: selectedPricing.discounts }
                       : {}),
                   } as never)}
                 where checkout_session_id = ${normalized.checkout_session_id} and store_id = ${storeId}`;
            }
            return 'order_placed';
          case 'order.balance_paid':
            return recordIssuedOrderPayment(tx, storeId, provider, normalized);
          case 'checkout.expired':
            await tx`select sellbase.release_checkout_session(${normalized.checkout_session_id})`;
            return 'released';
          case 'live_check.paid':
            return 'live_check';
          case 'payment.failed':
            // A terminal async failure, not a retriable card decline in an open session.
            await tx`select sellbase.release_checkout_session(${normalized.checkout_session_id})`;
            return 'released';
          case 'checkout.pending':
            return 'noted'; // keep the hold until a terminal payment event, never just a TTL
        }
      });
      // Deliver files and send the confirmation right away; pg_cron retries if this fails.
      if (
        outcome === 'order_placed' ||
        outcome === 'balance_recorded' ||
        outcome === 'refund_recorded'
      )
        kickJobs(deps);
      // A receipt may have committed before the live-check claim. Revisit duplicates
      // so unclaimed work recovers; the claim prevents another provider refund attempt.
      if (
        (outcome === 'live_check' || outcome === 'duplicate') &&
        normalized?.type === 'live_check.paid'
      )
        await completeLiveCheck(deps, storeId, normalized);
      return c.json({ received: true, outcome });
    } catch (error) {
      const known = fromDbError(error);
      if (!known) console.error('[sellbase-webhooks] unexpected error', error);
      const body = toErrorResponse(known ?? error);
      // Unsuccessful deliveries may be retried by the provider. Checkout validation
      // rolls back its receipt and local changes; live-check retries revisit their claim.
      const status =
        body.error.code === 'INTERNAL_ERROR' ? 500 : body.error.code === 'UNAUTHORIZED' ? 401 : 400;
      return c.json(body, status);
    }
  });

  return app;
}
