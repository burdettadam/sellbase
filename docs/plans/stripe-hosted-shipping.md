# Stripe-hosted shipping implementation

## Goal

Implement ADR 0018 as an opt-in, fixed-rate Stripe Checkout path. Stripe collects the shipping address and delivery choice; Sellbase keeps immutable catalog pricing, inventory reservations, tax/discount snapshots and order creation. Existing clients continue using merchant shipping unless they explicitly send `shipping_mode: "stripe_hosted"`.

## Work

1. Add validated optional `settings.checkout.stripe_hosted_shipping` with allowed countries and one to five named fixed rates; absence/null disables it.
2. Freeze the server-computed totals for every offered option in the existing checkout shipping snapshot. Pass only the final shipping charge for each option to Stripe, including zero-cost options. Do not enable automatic tax or provider discounts.
3. Bind each Stripe rate to the store, checkout and option. Verify signed selected address, rate, currency, line subtotal and final total, retrieving the immutable rate through the SDK when necessary.
4. Reconcile the selected snapshot and create the order in the same transaction as the webhook receipt. Preserve duplicate/out-of-order safety and unknown-payment stock holds. Copy the selected delivery snapshot into order metadata.
5. Update the React and web-component checkout to hand address/rate selection to Stripe only for opted-in full-payment shipping carts. Deposits and existing clients retain merchant shipping.
6. Run native unit, integration, type, formatting and build checks; use a disposable database and Stripe TEST for hosted acceptance. Leave production configuration unchanged.

## Acceptance

- Manual shipping, digital-only carts, bookings/deposits and existing totals remain compatible.
- One/multiple/zero-cost options, inclusive/exclusive local tax and free-shipping discounts reconcile exactly, without applying tax/discounts twice.
- Invalid country, address, rate binding, currency, line subtotal, shipping amount or final total fails before order/inventory effects.
- Duplicates, alternate event IDs, lost creation responses and delayed payment events cannot create duplicate orders or consume inventory twice.
- A TEST hosted checkout demonstrates address/option persistence, complete order/financial snapshots and unchanged closed production gates.

## Evidence policy

Committed source is implemented, not proof of hosted behavior. Record exact native check results and TEST provider evidence separately. No automatic live receipt claim can be established in TEST mode. No paid feature, live key, shipping label purchase or production gate is enabled by this change.
