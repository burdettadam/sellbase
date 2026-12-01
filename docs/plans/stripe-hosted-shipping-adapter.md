# Stripe-hosted shipping adapter

## Goal and scope

Allow an explicitly opted-in Sellbase cart to collect its shipping address and choose among one to five final-price shipping options in Stripe Checkout. The feature uses ordinary Checkout and Shipping Rates; it enables no automatic tax, billing, or other paid feature.

## Implementation

1. Require a real local checkout session; reject hosted shipping on balance and live-check payments. Send allowed countries, every fixed-price option including zero, and store/checkout/option binding metadata on each inline Shipping Rate.
2. Mark the Checkout Session with `sellbase_shipping_mode=stripe_hosted`. Preserve the manual Checkout path and its existing amount assertion.
3. Normalize shipping only on opted-in paid events. Validate the pinned 2024-06-20 fields, selected rate ID, recipient/address, safe integer totals, and the absence of Stripe-added tax or discounts. `line_amount` is Session `amount_subtotal`, covering the immutable base amount.
4. Retrieve the selected Shipping Rate through the official SDK and validate its fixed amount, currency, and binding metadata. Preserve the signed Session store/checkout markers and reject a different client_reference_id. The API must compare both Session and rate bindings against the stored checkout snapshot under its existing database lock.
5. Keep refund mapping untouched. Root integrates the new core contracts, persistence, API verification, and storefront changes separately.

## Verification

Add focused adapter tests for free and multiple options, invalid configuration, request metadata, selected rate binding, signed shipping fields, missing/invalid address or amounts, and unchanged manual events. Run native adapter and integrated API checks through the existing Windows workspace. No cloud execution, paid CI, repository clone, settings change, or deployment.

## Status

Adapter implementation and focused tests are prepared. Native execution is pending and requires the core/API contract changes from the integration branch. Mock tests and source inspection do not establish a successful hosted checkout; native and provider acceptance results remain to be recorded.
