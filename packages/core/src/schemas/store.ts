import { z } from 'zod';
import {
  amount,
  bps,
  countryCode,
  currency,
  email,
  id,
  locale,
  slug,
  timestamp,
} from './common.js';

export const staffRole = z.enum(['owner', 'admin', 'staff']);
export type StaffRole = z.infer<typeof staffRole>;

export const apiScope = z.enum([
  'catalog:read',
  'catalog:write',
  'orders:read',
  'orders:write',
  'refunds:write',
  'customers:read',
  'discounts:write',
  'settings:write',
  'integrations:write',
  'webhooks:write',
]);
export type ApiScope = z.infer<typeof apiScope>;

/**
 * Agent tokens never get money or data-export scopes unless the owner grants them
 * explicitly: `refunds:write` moves money, `webhooks:write` sends store data out.
 */
export const OPT_IN_SCOPES: readonly ApiScope[] = ['refunds:write', 'webhooks:write'];
export const DEFAULT_AGENT_SCOPES: readonly ApiScope[] = apiScope.options.filter(
  (s) => !OPT_IN_SCOPES.includes(s),
);

export const taxSettings = z.object({
  mode: z.enum(['inclusive', 'exclusive']).default('inclusive'),
  rate_bps: bps.default(0),
  applies_to_shipping: z.boolean().default(true),
});
export type TaxSettings = z.infer<typeof taxSettings>;

/** Predetermined delivery choices; destination-dependent rates keep merchant shipping. */
export const stripeHostedShippingSettings = z.object({
  currency,
  // Initial rollout: the existing order Address requires city and postal code.
  // Add countries only with country-aware address validation and hosted QA proof.
  allowed_countries: z
    .array(z.literal('US'))
    .min(1)
    .max(1)
    .refine((values) => new Set(values).size === values.length, 'Countries must be unique.'),
  options: z
    .array(
      z.object({
        id: z
          .string()
          .min(1)
          .max(80)
          .regex(/^[a-zA-Z0-9_-]+$/),
        label: z.string().trim().min(1).max(100),
        amount,
      }),
    )
    .min(1)
    .max(5)
    .refine(
      (values) => new Set(values.map((value) => value.id)).size === values.length,
      'Shipping option ids must be unique.',
    ),
});
export type StripeHostedShippingSettings = z.infer<typeof stripeHostedShippingSettings>;

/** Opt-in authority for eligible promotion codes from the connected Stripe account. */
export const stripeHostedDiscountSettings = z.object({ currency });
export type StripeHostedDiscountSettings = z.infer<typeof stripeHostedDiscountSettings>;

const checkoutSettings = z
  .object({
    required_consent: z
      .string()
      .min(3)
      .max(300)
      .nullable()
      .optional()
      .describe('A checkbox the buyer must accept to pay; its text is stored with the order.'),
    stripe_hosted_shipping: stripeHostedShippingSettings
      .nullable()
      .optional()
      .describe('Opt-in Stripe address and fixed delivery selection. Omit or set null to disable.'),
    stripe_hosted_discounts: stripeHostedDiscountSettings
      .nullable()
      .optional()
      .describe(
        'Opt in to eligible promotion codes from the connected Stripe account for supported full-payment carts. Omit or set null to retain merchant discounts.',
      ),
  })
  .loose();

export const storeSettings = z
  .object({
    tax: taxSettings.default({ mode: 'inclusive', rate_bps: 0, applies_to_shipping: true }),
    auto_label: z.boolean().default(false),
    checkout: checkoutSettings.optional(),
    brand_color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
  })
  .loose();

export const store = z.object({
  id,
  name: z.string().min(1).max(120),
  slug,
  default_currency: currency,
  default_locale: locale,
  timezone: z.string().min(1),
  country: countryCode,
  contact_email: email.nullable(),
  logo_url: z.url().nullable(),
  settings: storeSettings,
  platform_fee_bps: bps,
  created_at: timestamp,
  updated_at: timestamp,
});
export type Store = z.infer<typeof store>;

/** Partial settings for PATCH: no defaults, so omitted keys are left untouched. */
export const storeSettingsPatch = z
  .object({
    tax: z
      .object({
        mode: z.enum(['inclusive', 'exclusive']),
        rate_bps: bps,
        applies_to_shipping: z.boolean(),
      })
      .partial(),
    auto_label: z.boolean(),
    brand_color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    shipping: z.record(z.string(), z.unknown()),
    site_url: z.url().describe('The storefront; default landing page after payment links.'),
    checkout: checkoutSettings.partial(),
    abandoned_checkout: z
      .object({
        auto_email: z.boolean().describe('Email buyers who left without paying, once.'),
        delay_hours: z.number().int().min(1).max(72),
      })
      .partial(),
    download_page_url: z
      .url()
      .refine((u) => u.includes('%7Btoken%7D') || u.includes('{token}'), 'Must contain {token}')
      .nullable()
      .describe(
        'Store page for downloads, e.g. https://tienda.com/descargas/{token} (download-page component). Emails link there instead of straight to the file.',
      ),
  })
  .partial()
  .loose();

export const storeUpdateInput = store
  .pick({
    name: true,
    default_currency: true,
    default_locale: true,
    timezone: true,
    country: true,
    contact_email: true,
    logo_url: true,
  })
  .partial()
  .extend({ settings: storeSettingsPatch.optional() });
export type StoreUpdateInput = z.infer<typeof storeUpdateInput>;

export const auditActorType = z.enum(['staff', 'token', 'system', 'webhook']);

/** Events a webhook endpoint can subscribe to (the outbox event types). */
export const WEBHOOK_EVENTS = [
  'order.created',
  'order.paid',
  'order.deposit_paid',
  'order.cancelled',
  'payment.succeeded',
  'refund.created',
  'fulfillment.shipped',
  'booking.rescheduled',
  'booking.cancelled',
  'product.created',
  'product.updated',
  'product.archived',
  'inventory.oversold',
] as const;
export const webhookEvent = z.enum(WEBHOOK_EVENTS);
export type WebhookEvent = z.infer<typeof webhookEvent>;
