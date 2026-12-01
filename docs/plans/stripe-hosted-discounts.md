# Stripe-hosted promotion codes

## Goal

Move eligible Checkout promotion-code entry, eligibility and redemption to the connected Stripe account in the same readiness release as SDK transport, hosted shipping and refund reconciliation. The explicit store opt-in authorizes eligible account-level codes; this does not mirror Sellbase automatic, stacked, product/collection or free-shipping rules.

## Bounded contract

- `settings.checkout.stripe_hosted_discounts: { currency }`; null or absent preserves merchant behavior.
- Store checkout and cart views expose optional `discount_mode: merchant | stripe_hosted`; checkout accepts the same explicit optional mode.
- Eligible carts use full payment, matching configured/store/cart currency, inclusive local tax or zero tax, and no entered/applied Sellbase discount. Unsupported explicit requests fail before provider creation; legacy clients retain their existing flow.
- Stripe Checkout owns code collection. No Stripe Tax, invoice feature, custom domain or API-version change.

## Implementation and integrity

Freeze gross cart-line identities, quantities, local tax settings and shipping context. Bind each Stripe inline product to its store, local checkout and cart line. Retrieve every provider line allocation after signed completion; validate the Session, full line set, gross amounts, discounts, zero provider tax, fixed shipping and final total. Recompute local tax from the validated discounted gross amounts, and atomically update shipping/discount/order snapshots under one checkout-row lock before order placement. Provider coupon/promotion identities remain metadata, not local UUID discount redemptions. Include zero-cost full-discount checkout and immutable duplicate completion.

## Validation

Core tests cover allocation, inclusive/zero tax, gross and binding failures, local-discount exclusion and zero totals. Adapter tests cover opt-in request fields, signed evidence, full pagination, malformed bindings and identifiers. API database tests cover the joint shipping/discount transaction, changed shipping selection, zero-cost orders, rollback/retry and completed immutability. Run native unit/type/build/database gates on the complete branch; hosted TEST acceptance follows exact artifact reproduction. No code/test claim implies live readiness.

## Ownership

Receipt-policy agent owns core DTO/settings/contracts/helpers and API checkout/pricing/webhook coordination and tests. Adapter agent owns Stripe transport/parser/helper and adapter tests. Root coordinates frontend adoption and native validation. All work stays on the reviewed readiness branch; published migrations remain unchanged.


## Storefront adoption

The coordinated [UI plan](stripe-hosted-discounts-ui.md) covers store/cart/full-payment/currency gates, provider-hosted code entry, existing-code removal, provisional totals and estimated tax, deposit limitations, and legacy/request regression tests. Cart capability checks the active Stripe adapter as well as pricing eligibility.

