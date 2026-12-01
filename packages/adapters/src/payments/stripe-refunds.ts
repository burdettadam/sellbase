import {
  sellbaseError,
  type NormalizedRefundEvent,
  type ProviderEvent,
  type ProviderRefund,
} from '@sellbase/core';
import { z } from 'zod';

export const STRIPE_REFUND_EVENTS = ['refund.created', 'refund.updated', 'refund.failed'] as const;

const providerId = (prefix: string) =>
  z
    .string()
    .startsWith(prefix)
    .min(prefix.length + 1)
    .refine((value) => !/\s|_secret_/.test(value));
const metadata = z.record(z.string(), z.string());
const refundSchema = z.object({
  id: providerId('re_'),
  object: z.literal('refund'),
  payment_intent: z.union([
    providerId('pi_'),
    z.object({ id: providerId('pi_'), metadata: metadata.nullish() }),
  ]),
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[a-z]{3}$/i),
  status: z.enum(['pending', 'requires_action', 'succeeded', 'failed', 'canceled']),
  metadata: metadata.nullish(),
});
const bindingSchema = z
  .object({
    refund_id: z.uuid().optional(),
    store_id: z.uuid().optional(),
    payment_store_id: z.uuid().optional(),
    notify_customer: z.enum(['true', 'false']).optional(),
  })
  .refine((value) => !value.refund_id || Boolean(value.store_id))
  .refine(
    (value) =>
      !value.store_id || !value.payment_store_id || value.store_id === value.payment_store_id,
  );

function invalidRefund() {
  return sellbaseError(
    'VALIDATION_ERROR',
    'Invalid Stripe refund.',
    'Check the refund fields, payment identity and webhook API version in Stripe.',
  );
}

/** A signature alone does not validate the financial fields or claim metadata. */
export function stripeRefund(input: unknown): ProviderRefund {
  const parsed = refundSchema.safeParse(input);
  if (!parsed.success) throw invalidRefund();
  const refund = parsed.data;
  const meta = refund.metadata ?? {};
  const payment = refund.payment_intent;
  const binding = bindingSchema.safeParse({
    refund_id: meta.sellbase_refund_id,
    store_id: meta.sellbase_store_id,
    payment_store_id:
      typeof payment === 'string' ? undefined : payment.metadata?.sellbase_store_id,
    notify_customer: meta.sellbase_notify_customer,
  });
  if (!binding.success) throw invalidRefund();
  return {
    provider_refund_id: refund.id,
    provider_payment_id: typeof payment === 'string' ? payment : payment.id,
    amount: refund.amount,
    currency: refund.currency.toUpperCase(),
    status:
      refund.status === 'succeeded'
        ? 'succeeded'
        : refund.status === 'failed' || refund.status === 'canceled'
          ? 'failed'
          : 'pending',
    ...(binding.data.refund_id ? { refund_id: binding.data.refund_id } : {}),
    ...(binding.data.store_id ? { store_id: binding.data.store_id } : {}),
    ...(binding.data.payment_store_id
      ? { payment_store_id: binding.data.payment_store_id }
      : {}),
    ...(typeof payment !== 'string' && payment.metadata?.sellbase_payment_kind === 'live_check'
      ? { payment_kind: 'live_check' as const }
      : {}),
    ...(binding.data.notify_customer !== undefined
      ? { notify_customer: binding.data.notify_customer === 'true' }
      : {}),
  };
}

export function mapStripeRefundEvent(event: ProviderEvent): NormalizedRefundEvent | null {
  if (!STRIPE_REFUND_EVENTS.some((type) => type === event.type)) return null;
  const envelope = z
    .object({
      id: z.string().min(1),
      data: z.object({ object: z.unknown() }),
    })
    .safeParse(event);
  if (!envelope.success) throw invalidRefund();
  // Older Charges API refunds outside Sellbase have no PaymentIntent. They cannot
  // match a Sellbase payment, but malformed claimed refunds still fail closed.
  const unrelated = z
    .object({
      payment_intent: z.null(),
      metadata: metadata.nullish(),
    })
    .safeParse(envelope.data.data.object);
  if (
    unrelated.success &&
    !Object.keys(unrelated.data.metadata ?? {}).some((key) => key.startsWith('sellbase_'))
  ) {
    return null;
  }
  return {
    type: 'refund.updated',
    provider_event_id: event.id,
    ...stripeRefund(envelope.data.data.object),
  };
}
