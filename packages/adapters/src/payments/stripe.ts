import {
  sellbaseError,
  type CreateCheckoutInput,
  type NormalizedPaymentEvent,
  type PaymentAccount,
  type PaymentMethod,
  type PaymentsAdapter,
  type ProviderEvent,
  type RefundOperation,
  type RefundResult,
} from '@sellbase/core';
import Stripe from 'stripe';
import { z } from 'zod';

/**
 * Stripe payments over the REST API with fetch; signed webhooks use Stripe's SDK
 * with Web Crypto in Deno Edge Functions, Node and workers. Phase 1: redirect with cards
 * (Apple Pay / Google Pay come with cards). OXXO and other deferred methods: Phase 2.
 */

const API = 'https://api.stripe.com/v1';
/** Pinned so payloads do not change when the account's default version moves. */
export const STRIPE_API_VERSION = '2024-06-20';
/** Checkout events Sellbase needs (orders, balances, expiry, live checks). */
export const STRIPE_WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
];
/** Stripe Checkout sessions must live at least 30 minutes. */
const MIN_SESSION_MS = 31 * 60_000;
/** Bound the entire retrieve/expire/retrieve operation, including response bodies. */
const CHECKOUT_EXPIRY_TIMEOUT_MS = 5_000;
/** Reject webhook timestamps older than this (replay protection). */
const WEBHOOK_TOLERANCE_S = 300;
const webhookCrypto = Stripe.createSubtleCryptoProvider();

type FormValue =
  string | number | boolean | null | undefined | FormValue[] | { [key: string]: FormValue };

/** Encodes nested objects the way Stripe expects: a[b][0][c]=1. */
export function toStripeForm(value: Record<string, FormValue>): URLSearchParams {
  const params = new URLSearchParams();
  const walk = (prefix: string, v: FormValue) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((item, i) => walk(`${prefix}[${i}]`, item));
    else if (typeof v === 'object')
      for (const [k, inner] of Object.entries(v)) walk(`${prefix}[${k}]`, inner);
    else params.append(prefix, String(v));
  };
  for (const [key, v] of Object.entries(value)) walk(key, v);
  return params;
}

interface StripeError {
  error?: { message?: string; code?: string; type?: string };
}

function constructStripeEvent(payload: string, header: string, secret: string, nowSeconds: number) {
  // The static helper requires no API client/key and makes no network requests.
  // Stripe's receive time is in milliseconds; the public helper below uses seconds.
  return Stripe.webhooks.constructEventAsync(
    payload,
    header,
    secret,
    WEBHOOK_TOLERANCE_S,
    webhookCrypto,
    nowSeconds * 1000,
  );
}

/** Verifies a Stripe JSON event against its raw body, using Stripe's timestamp policy. */
export async function verifyStripeSignature(
  payload: string,
  header: string,
  secret: string,
  nowSeconds: number,
) {
  await constructStripeEvent(payload, header, secret, nowSeconds);
}

/** Line items that add up exactly to `amount_total` (discounts and tax already applied). */
export function checkoutLineItems(input: CreateCheckoutInput) {
  const currency = input.currency.toLowerCase();
  // Each line is sent as one item whose price is the discounted line total, so Stripe
  // shows exactly what Sellbase computed (a per-unit price could not carry split cents).
  const items: FormValue[] = input.lines.map((line) => ({
    quantity: 1,
    price_data: {
      currency,
      unit_amount: line.total_amount,
      product_data: {
        name: line.quantity > 1 ? `${line.title} × ${line.quantity}` : line.title,
        ...(line.image_url ? { images: [line.image_url] } : {}),
      },
    },
  }));
  const linesTotal = input.lines.reduce((sum, l) => sum + l.total_amount, 0);
  const extra = input.amount_total - linesTotal - input.shipping_amount;
  if (extra < 0) {
    throw sellbaseError(
      'INTERNAL_ERROR',
      'Checkout lines exceed the total.',
      'Report this as a bug.',
      { extra },
    );
  }
  if (extra > 0) {
    // Tax added on top (exclusive mode). Inclusive tax is already inside the lines.
    items.push({
      quantity: 1,
      price_data: { currency, unit_amount: extra, product_data: { name: 'Impuestos / Tax' } },
    });
  }
  return items;
}

function paymentMethodFrom(obj: { payment_method_types?: string[] | undefined }): PaymentMethod {
  const type = obj.payment_method_types?.[0];
  return type === 'oxxo' ? 'oxxo' : type === 'customer_balance' ? 'spei' : 'card';
}

// A valid signature authenticates the bytes; it does not validate the fields that
// Sellbase uses to update money and reservations. Ignore unrelated events first.
const checkoutReferenceSchema = z.object({
  id: z.string().min(1),
  data: z.object({
    object: z.object({
      metadata: z.record(z.string(), z.unknown()).nullish(),
      client_reference_id: z.unknown().optional(),
    }),
  }),
});

const checkoutWebhookSchema = z.object({
  id: z.string().min(1),
  data: z.object({
    object: z.object({
      id: z.string().min(1),
      payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
      amount_total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      currency: z.string().regex(/^[a-z]{3}$/i),
      payment_intent: z
        .string()
        .startsWith('pi_')
        .min(4)
        .refine((id) => !/\s|_secret_/.test(id))
        .nullable(),
      client_reference_id: z.string().min(1).nullish(),
      metadata: z.record(z.string(), z.string()).nullish(),
      payment_method_types: z.array(z.string()).optional(),
    }),
  }),
});

const checkoutStateSchema = z.object({
  id: z.string(),
  status: z.enum(['open', 'complete', 'expired']),
  payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
  metadata: z.record(z.string(), z.string()),
});

const REFUND_TIMEOUT_MS = 5_000;
const REFUND_MAX_PAGES = 5;
const REFUND_PAGE_SIZE = 100;

const paymentIdSchema = z.string().regex(/^pi_[A-Za-z0-9]+$/);
const refundIdSchema = z.string().regex(/^re_[A-Za-z0-9]+$/);
const accountIdSchema = z.string().regex(/^acct_[A-Za-z0-9]+$/);
const moneySchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const refundOperationSchema = z.object({
  refund_id: z.string().uuid(),
  store_id: z.string().uuid(),
  order_id: z.string().uuid(),
  provider_payment_id: paymentIdSchema,
  amount: moneySchema.refine((value) => value > 0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  provider_account_id: accountIdSchema,
  provider_mode: z.enum(['test', 'live']),
});

const stripeRefundSchema = z.object({
  id: refundIdSchema,
  object: z.literal('refund'),
  payment_intent: paymentIdSchema.nullable(),
  amount: moneySchema.refine((value) => value > 0),
  currency: z.string().regex(/^[a-z]{3}$/),
  metadata: z.record(z.string(), z.string()).nullable(),
  status: z.enum(['pending', 'requires_action', 'succeeded', 'failed', 'canceled']).nullable(),
});

const stripeRefundListSchema = z.object({
  object: z.literal('list'),
  url: z.literal('/v1/refunds'),
  has_more: z.boolean(),
  data: z.array(stripeRefundSchema).max(REFUND_PAGE_SIZE),
});

const refundPaymentSchema = z.object({
  id: paymentIdSchema,
  object: z.literal('payment_intent'),
  livemode: z.boolean(),
  currency: z.string().regex(/^[a-z]{3}$/),
  amount_received: moneySchema,
});

function refundMetadata(operation: RefundOperation) {
  return {
    sellbase_refund_version: '1',
    sellbase_refund_id: operation.refund_id,
    sellbase_store_id: operation.store_id,
    sellbase_order_id: operation.order_id,
  };
}

function checkedRefund(value: unknown, operation: RefundOperation) {
  const refund = stripeRefundSchema.parse(value);
  if (
    refund.payment_intent !== operation.provider_payment_id ||
    refund.amount !== operation.amount ||
    refund.currency !== operation.currency.toLowerCase() ||
    !Object.entries(refundMetadata(operation)).every(
      ([key, expected]) => refund.metadata?.[key] === expected,
    )
  )
    throw new Error('Stripe refund does not match its durable operation.');
  return refund;
}

function refundResult(refund: { id: string; status: string | null }): RefundResult {
  return {
    provider_refund_id: refund.id,
    status:
      refund.status === 'succeeded'
        ? 'succeeded'
        : refund.status === 'failed' || refund.status === 'canceled'
          ? 'failed'
          : 'pending',
  };
}

/** One deadline covers requests and bodies, including a transport that ignores abort. */
async function refundBudget<T>(
  parent: AbortSignal | undefined,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('Stripe refund deadline or cancellation.'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
  const timer = setTimeout(cancel, REFUND_TIMEOUT_MS);
  if (parent?.aborted) cancel();
  else parent?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return action(controller.signal);
      }),
      aborted,
    ]);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', cancel);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  }
}

const isTestKey = (key: string) => /^(sk|rk)_test_/.test(key);

export function stripePayments(options: {
  secretKey: string;
  fetch?: typeof fetch;
  now?: () => Date;
}): PaymentsAdapter {
  const secretKey = options.secretKey;
  const credentialMode = /^(?:sk|rk)_test_/.test(secretKey)
    ? 'test'
    : /^(?:sk|rk)_live_/.test(secretKey)
      ? 'live'
      : null;
  let verifiedAccountId: string | null = null;
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());

  async function call<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: URLSearchParams,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await doFetch(`${API}${path}`, {
      method,
      ...(signal ? { signal } : {}),
      headers: {
        authorization: `Bearer ${secretKey}`,
        'stripe-version': STRIPE_API_VERSION,
        ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      ...(body ? { body } : {}),
    });
    const json = (await res.json()) as T & StripeError;
    if (!res.ok) {
      const message = json.error?.message ?? `Stripe returned ${res.status}`;
      throw sellbaseError(
        res.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_ERROR',
        `Stripe: ${message}`,
        res.status === 401
          ? 'The Stripe secret key is invalid. Reconnect with POST /integrations/stripe/connect.'
          : 'Check the Stripe dashboard logs for this request.',
        { stripe_code: json.error?.code, status: res.status },
      );
    }
    return json;
  }

  return {
    id: 'stripe',

    supportedMethods(country) {
      return country === 'MX' ? ['card', 'oxxo'] : ['card'];
    },

    async createCheckout(input) {
      const expiresAt = Math.max(input.expires_at.getTime(), now().getTime() + MIN_SESSION_MS);
      const metadata: Record<string, string> = input.live_check_id
        ? {
            sellbase_live_check_id: input.live_check_id,
            sellbase_payment_kind: 'live_check',
            sellbase_store_id: input.store_id,
          }
        : input.order_id
          ? {
              sellbase_order_id: input.order_id,
              sellbase_payment_kind: 'balance',
              sellbase_store_id: input.store_id,
            }
          : {
              sellbase_checkout_session_id: input.checkout_session_id ?? '',
              sellbase_store_id: input.store_id,
            };
      const body = toStripeForm({
        mode: 'payment',
        customer_email: input.email,
        client_reference_id:
          input.live_check_id ?? input.order_id ?? input.checkout_session_id ?? undefined,
        success_url: input.success_url,
        cancel_url: input.cancel_url,
        expires_at: Math.floor(expiresAt / 1000),
        locale: input.locale?.startsWith('es') ? 'es' : 'auto',
        payment_method_types: ['card'],
        line_items: checkoutLineItems(input),
        ...(input.shipping_amount > 0
          ? {
              shipping_options: [
                {
                  shipping_rate_data: {
                    type: 'fixed_amount',
                    display_name: 'Envío',
                    fixed_amount: {
                      amount: input.shipping_amount,
                      currency: input.currency.toLowerCase(),
                    },
                  },
                },
              ],
            }
          : {}),
        metadata,
        payment_intent_data: { metadata, ...(input.email ? { receipt_email: input.email } : {}) },
      });
      const session = await call<{ id: string; url: string; amount_total: number }>(
        'POST',
        '/checkout/sessions',
        body,
        input.idempotency_key,
      );
      if (session.amount_total !== input.amount_total) {
        throw sellbaseError(
          'INTERNAL_ERROR',
          `Stripe computed ${session.amount_total} but Sellbase expected ${input.amount_total}.`,
          'Report this as a bug; the checkout was not started.',
        );
      }
      return { mode: 'redirect', provider_session_id: session.id, url: session.url };
    },

    async expireCheckout(input) {
      const path = `/checkout/sessions/${encodeURIComponent(input.provider_session_id)}`;
      const controller = new AbortController();
      const cancel = () => controller.abort(input.signal?.reason);
      if (input.signal?.aborted) cancel();
      else input.signal?.addEventListener('abort', cancel, { once: true });
      const timeout = setTimeout(() => controller.abort(), CHECKOUT_EXPIRY_TIMEOUT_MS);
      const stateOf = (value: unknown) => {
        const session = checkoutStateSchema.parse(value);
        if (
          session.id !== input.provider_session_id ||
          session.metadata.sellbase_checkout_session_id !== input.checkout_session_id ||
          session.metadata.sellbase_store_id !== input.store_id
        ) {
          throw new Error('Stripe Checkout Session does not match the reserved checkout.');
        }
        if (session.status !== 'complete' && session.payment_status === 'paid') {
          throw new Error('Stripe Checkout Session has an inconsistent payment state.');
        }
        return session.status;
      };
      try {
        controller.signal.throwIfAborted();
        const current = stateOf(
          await call<unknown>('GET', path, undefined, undefined, controller.signal),
        );
        if (current !== 'open') return current;
        try {
          return stateOf(
            await call<unknown>(
              'POST',
              `${path}/expire`,
              undefined,
              `expire-${input.checkout_session_id}`,
              controller.signal,
            ),
          );
        } catch {
          // Payment may have won the race, or Stripe may have expired the session before
          // the response was lost. An error alone is never evidence that stock is free.
          // If our budget was exhausted, retry on the next jobs run instead.
          controller.signal.throwIfAborted();
          return stateOf(await call<unknown>('GET', path, undefined, undefined, controller.signal));
        }
      } finally {
        clearTimeout(timeout);
        input.signal?.removeEventListener('abort', cancel);
      }
    },

    async verifyWebhook(req, secret) {
      const payload = await req.text();
      const event = await constructStripeEvent(
        payload,
        req.headers.get('stripe-signature') ?? '',
        secret,
        Math.floor(now().getTime() / 1000),
      );
      return {
        id: event.id,
        type: event.type,
        data: event.data,
        ...(event.livemode !== undefined ? { livemode: event.livemode } : {}),
      };
    },

    mapEvent(evt: ProviderEvent): NormalizedPaymentEvent | null {
      if (!STRIPE_WEBHOOK_EVENTS.includes(evt.type)) return null;
      const reference = checkoutReferenceSchema.safeParse(evt);
      if (reference.success) {
        const session = reference.data.data.object;
        const claimed =
          Boolean(session.client_reference_id) ||
          Object.keys(session.metadata ?? {}).some((key) => key.startsWith('sellbase_'));
        // The connected account can also use setup/subscription Checkout Sessions.
        // Their nullable payment fields are irrelevant without a Sellbase reference.
        if (!claimed) return null;
      }
      const parsed = checkoutWebhookSchema.safeParse(evt);
      if (!parsed.success) {
        throw sellbaseError(
          'VALIDATION_ERROR',
          'Invalid Stripe Checkout event.',
          'Check the event fields and webhook API version in the Stripe dashboard.',
        );
      }
      const obj = parsed.data.data.object;
      if (
        (evt.type === 'checkout.session.async_payment_succeeded' &&
          obj.payment_status !== 'paid') ||
        (evt.type === 'checkout.session.async_payment_failed' && obj.payment_status !== 'unpaid') ||
        (evt.type === 'checkout.session.expired' && obj.payment_status === 'paid') ||
        (obj.payment_status === 'no_payment_required' && obj.amount_total !== 0) ||
        (obj.payment_status === 'paid' && obj.amount_total > 0 && !obj.payment_intent)
      ) {
        throw sellbaseError(
          'VALIDATION_ERROR',
          'The Stripe Checkout event has an inconsistent payment state.',
          'Reconcile the Checkout Session in Stripe before retrying the event.',
        );
      }
      if (obj.metadata?.sellbase_payment_kind === 'live_check') {
        const id = obj.metadata.sellbase_live_check_id;
        if (id && evt.type === 'checkout.session.completed' && obj.payment_status === 'paid') {
          return {
            type: 'live_check.paid',
            provider_event_id: evt.id,
            live_check_id: id,
            provider_payment_id: obj.payment_intent ?? obj.id,
            amount: obj.amount_total,
            currency: obj.currency.toUpperCase(),
          };
        }
        return null;
      }
      if (obj.metadata?.sellbase_payment_kind === 'balance' && obj.metadata.sellbase_order_id) {
        if (evt.type === 'checkout.session.completed' && obj.payment_status === 'paid') {
          return {
            type: 'order.balance_paid',
            provider_event_id: evt.id,
            order_id: obj.metadata.sellbase_order_id,
            provider_session_id: obj.id,
            provider_payment_id: obj.payment_intent ?? obj.id,
            method: paymentMethodFrom(obj),
            amount: obj.amount_total,
            currency: obj.currency.toUpperCase(),
            raw: { stripe_checkout_session_id: obj.id },
          };
        }
        return null;
      }
      const sessionId = obj.metadata?.sellbase_checkout_session_id ?? obj.client_reference_id;
      if (!sessionId) return null; // not a Sellbase checkout
      const paid = {
        type: 'checkout.paid' as const,
        provider_event_id: evt.id,
        checkout_session_id: sessionId,
        provider_session_id: obj.id,
        provider_payment_id: obj.payment_intent ?? obj.id,
        method: paymentMethodFrom(obj),
        amount: obj.amount_total,
        currency: obj.currency.toUpperCase(),
        raw: { stripe_checkout_session_id: obj.id, payment_status: obj.payment_status },
      };
      switch (evt.type) {
        case 'checkout.session.completed':
          return obj.payment_status === 'unpaid'
            ? {
                type: 'checkout.pending',
                provider_event_id: evt.id,
                checkout_session_id: sessionId,
                provider_session_id: obj.id,
                method: paymentMethodFrom(obj),
              }
            : paid;
        case 'checkout.session.async_payment_succeeded':
          return paid;
        case 'checkout.session.async_payment_failed':
          return {
            type: 'payment.failed',
            provider_event_id: evt.id,
            checkout_session_id: sessionId,
            provider_session_id: obj.id,
            reason: 'async payment failed',
          };
        case 'checkout.session.expired':
          return {
            type: 'checkout.expired',
            provider_event_id: evt.id,
            checkout_session_id: sessionId,
            provider_session_id: obj.id,
          };
        default:
          return null;
      }
    },

    async refund(input) {
      const operation =
        input.operation === undefined ? null : refundOperationSchema.parse(input.operation);
      const paymentId = input.provider_payment_id;
      const amount = input.amount;
      const reason = input.reason;
      const idempotencyKey = input.idempotency_key;
      if (
        operation &&
        (operation.provider_payment_id !== paymentId ||
          operation.amount !== amount ||
          operation.provider_mode !== credentialMode ||
          operation.provider_account_id !== verifiedAccountId ||
          idempotencyKey !== `refund-${operation.refund_id}`)
      ) {
        throw sellbaseError(
          'VALIDATION_ERROR',
          'The refund operation does not match its verified payment context.',
          'Keep the existing operation and reconcile it before another refund.',
        );
      }
      const body = toStripeForm({
        payment_intent: paymentId,
        amount,
        metadata: { reason, ...(operation ? refundMetadata(operation) : {}) },
      });
      const create = (signal?: AbortSignal) =>
        call<{ id: string; status: string }>('POST', '/refunds', body, idempotencyKey, signal);
      const response = operation ? await refundBudget(undefined, create) : await create();
      return refundResult(operation ? checkedRefund(response, operation) : response);
    },

    async lookupRefund(input) {
      try {
        // Parsing copies the operation so caller mutation cannot retarget lookup.
        const operation = refundOperationSchema.parse(input);
        const providerRefundId =
          input.provider_refund_id == null ? null : refundIdSchema.parse(input.provider_refund_id);
        const parentSignal = input.signal;
        if (operation.provider_mode !== credentialMode) {
          throw new Error('Stripe credentials do not match the refund mode.');
        }
        return await refundBudget(parentSignal, async (signal) => {
          const get = async (path: string): Promise<unknown> => {
            signal.throwIfAborted();
            const value = await call<unknown>('GET', path, undefined, undefined, signal);
            signal.throwIfAborted();
            return value;
          };
          const account = z.object({ id: accountIdSchema }).parse(await get('/account'));
          if (account.id !== operation.provider_account_id) {
            throw new Error('Stripe account does not match the refund operation.');
          }
          const payment = refundPaymentSchema.parse(
            await get(`/payment_intents/${encodeURIComponent(operation.provider_payment_id)}`),
          );
          if (
            payment.id !== operation.provider_payment_id ||
            payment.livemode !== (operation.provider_mode === 'live') ||
            payment.currency !== operation.currency.toLowerCase() ||
            payment.amount_received < operation.amount
          )
            throw new Error('Stripe payment does not match the refund operation.');
          if (providerRefundId) {
            const found = checkedRefund(
              await get(`/refunds/${encodeURIComponent(providerRefundId)}`),
              operation,
            );
            if (found.id !== providerRefundId)
              throw new Error('Stripe returned a different refund.');
            return refundResult(found);
          }
          let cursor: string | undefined;
          let match: z.infer<typeof stripeRefundSchema> | null = null;
          const seen = new Set<string>();
          for (let pageNumber = 0; pageNumber < REFUND_MAX_PAGES; pageNumber += 1) {
            const query = new URLSearchParams({
              payment_intent: operation.provider_payment_id,
              limit: String(REFUND_PAGE_SIZE),
            });
            if (cursor) query.set('starting_after', cursor);
            const page = stripeRefundListSchema.parse(await get(`/refunds?${query}`));
            for (const candidate of page.data) {
              if (seen.has(candidate.id))
                throw new Error('Stripe refund pagination repeated an ID.');
              seen.add(candidate.id);
              if (
                candidate.payment_intent !== operation.provider_payment_id ||
                candidate.currency !== operation.currency.toLowerCase()
              ) {
                throw new Error('Stripe refund list does not match its payment filter.');
              }
              if (candidate.metadata?.sellbase_refund_id === operation.refund_id) {
                const checked = checkedRefund(candidate, operation);
                if (match) throw new Error('More than one Stripe refund claims this operation.');
                match = checked;
              }
            }
            // A first match is insufficient while another page can contain a duplicate.
            if (!page.has_more) return match ? refundResult(match) : null;
            const last = page.data.at(-1);
            if (!last || last.id === cursor)
              throw new Error('Stripe refund pagination cannot advance.');
            cursor = last.id;
          }
          throw new Error('Stripe refund pagination is incomplete.');
        });
      } catch {
        throw sellbaseError(
          'INTERNAL_ERROR',
          'The Stripe refund outcome could not be confirmed.',
          'Keep the pending operation and retry read-only reconciliation later.',
        );
      }
    },

    async sandboxCharge(input) {
      if (!isTestKey(secretKey)) {
        throw sellbaseError(
          'FORBIDDEN',
          'Test purchases only run with Stripe test keys.',
          'Connect a test key (sk_test_…) or run test_purchase in a staging project.',
        );
      }
      const intent = await call<{ id: string; status: string; amount: number; currency: string }>(
        'POST',
        '/payment_intents',
        toStripeForm({
          amount: input.amount,
          currency: input.currency.toLowerCase(),
          payment_method: 'pm_card_visa',
          confirm: true,
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
          description: 'Sellbase test purchase',
          metadata: input.metadata,
        }),
        input.idempotency_key,
      );
      if (intent.status !== 'succeeded') {
        throw sellbaseError(
          'VALIDATION_ERROR',
          `Stripe test payment ended as "${intent.status}".`,
          'Check the Stripe dashboard (test mode) for this PaymentIntent.',
          { payment_intent: intent.id },
        );
      }
      return {
        provider_payment_id: intent.id,
        method: 'card',
        amount: intent.amount,
        currency: intent.currency.toUpperCase(),
      };
    },

    mode() {
      return isTestKey(secretKey) ? 'test' : 'live';
    },

    async account({ signal }: { signal?: AbortSignal } = {}): Promise<PaymentAccount> {
      const a = await call<{
        id: string;
        country: string;
        default_currency: string;
        charges_enabled: boolean;
        payouts_enabled: boolean;
        details_submitted: boolean;
        business_profile?: { name?: string | null };
        settings?: { dashboard?: { display_name?: string | null } };
      }>('GET', '/account', undefined, undefined, signal);
      signal?.throwIfAborted();
      const id = accountIdSchema.parse(a.id);
      const account: PaymentAccount = {
        id,
        name: a.business_profile?.name ?? a.settings?.dashboard?.display_name ?? null,
        country: a.country,
        default_currency: a.default_currency.toUpperCase(),
        mode: isTestKey(secretKey) ? 'test' : 'live',
        charges_enabled: a.charges_enabled,
        payouts_enabled: a.payouts_enabled,
        details_submitted: a.details_submitted,
      };
      verifiedAccountId = id;
      return account;
    },

    async ensureWebhook(url, { haveSecret }) {
      const list = await call<{ data: { id: string; url: string }[] }>(
        'GET',
        '/webhook_endpoints?limit=100',
      );
      const existing = list.data.find((e) => e.url === url);
      if (existing && haveSecret) {
        await call(
          'POST',
          `/webhook_endpoints/${existing.id}`,
          toStripeForm({ enabled_events: STRIPE_WEBHOOK_EVENTS, disabled: false }),
        );
        return { endpoint_id: existing.id, secret: null, created: false };
      }
      // Stripe only shows a signing secret at creation: without ours, start over.
      if (existing) await call('DELETE', `/webhook_endpoints/${existing.id}`);
      const created = await call<{ id: string; secret: string }>(
        'POST',
        '/webhook_endpoints',
        toStripeForm({
          url,
          enabled_events: STRIPE_WEBHOOK_EVENTS,
          api_version: STRIPE_API_VERSION,
          description: 'Sellbase: orders and payments',
          metadata: { sellbase: 'true' },
        }),
      );
      return { endpoint_id: created.id, secret: created.secret, created: true };
    },

    async test() {
      const account = await this.account?.();
      if (!account) return { ok: false, message: 'Could not read the Stripe account.' };
      const mode = account.mode === 'test' ? 'test mode' : 'live mode';
      return {
        ok: true,
        message: `Connected to Stripe account ${account.name ?? account.id} (${account.country}, ${mode})${
          !account.charges_enabled && account.mode === 'live'
            ? '. Warning: live charges are not enabled yet; finish activation in the Stripe dashboard.'
            : ''
        }.`,
      };
    },
  };
}
