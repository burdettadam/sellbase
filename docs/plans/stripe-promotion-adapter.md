# Stripe promotion-code adapter plan

## Scope

Add an explicit `stripe_hosted` discount mode to full-payment cart Checkout. The API owns eligibility and freezes local gross lines, tax policy and shipping options; the adapter exposes Stripe promotion-code entry and returns authenticated Session totals plus independently retrieved, complete per-line allocations. Existing merchant-calculated checkout, balance payments, live checks, shipping and refunds retain their contracts.

## Implementation

1. Send each original cart line as one aggregate Stripe line with stable store/checkout/line metadata on its inline product. Reject missing or duplicate line bindings and any synthetic exclusive-tax amount in this mode.
2. Keep API `2024-06-20`, card-only payment methods and explicit request idempotency. Enable promotion codes only for the opted-in cart; no Stripe Tax or invoice feature is enabled.
3. Parse signed discount totals and cart bindings. Retrieve the completed Session with `total_details.breakdown` and all paginated line items with product and discount expansions. Bound the entire read with an abort deadline, reject incomplete pagination, and validate exact integer amounts, currencies, line bindings, zero provider tax, unchanged shipping and aggregate allocation sums.
4. Preserve zero-total `no_payment_required` checkout. Expose provider discount/coupon/promotion IDs for the API snapshot without fabricating local discount IDs.
5. Add focused adapter tests for wire parameters, pagination, metadata and money mismatches, zero-total/free delivery, tax rejection, timeout and provider errors. Run package typecheck and tests on the existing native workspace after the core/API DTO changes land.

## Primary references

- https://docs.stripe.com/api/checkout/sessions/create?api-version=2024-06-20
- https://docs.stripe.com/api/checkout/sessions/line_items?api-version=2024-06-20
- https://docs.stripe.com/api/discounts/object?api-version=2024-06-20
- https://docs.stripe.com/api/checkout/sessions/object.md?query=line_items&api-version=2024-06-20
- https://docs.stripe.com/api/checkout/sessions/object.md?query=total_details&api-version=2024-06-20
- https://github.com/stripe/stripe-node/blob/v16.2.0/types/Checkout/Sessions.d.ts
- https://github.com/stripe/stripe-node/blob/v16.2.0/types/LineItems.d.ts
- https://github.com/stripe/stripe-node/blob/v16.2.0/types/Discounts.d.ts

The pinned wire version embeds `discount.coupon`; SDK 23 types describe a newer shape, so provider responses are validated at the unknown boundary instead of cast to that newer DTO. A Session's embedded `line_items` is incomplete by design; the dedicated paginated endpoint supplies the allocation proof.

## Validation status

Source and focused tests are prepared for native execution; no tests or hosted purchases are claimed by this plan.
