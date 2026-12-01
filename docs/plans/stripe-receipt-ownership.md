# Stripe receipt ownership and acceptance plan

## Goal

Use Stripe's payment receipts for proof of payment while keeping Sellbase responsible for order and fulfillment messages. This is the receipt follow-up to ADR 0018 and the approved Stripe responsibility transfer milestone.

## Evidence and status

Source audit: `3cc684de499e69602082b481d9f52cb7178f0335`, reviewed on 2026-12-01.

| Finding                                                                                                     | Evidence                                                                                                                                            | Status                                                          |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Checkout already supplies a receipt recipient                                                               | `packages/adapters/src/payments/stripe.ts` sets `payment_intent_data.receipt_email`                                                                 | Verified in source                                              |
| There is no separate successful-payment email in the jobs handler                                           | `handle()` in `packages/api/src/jobs.ts` has no `payment.succeeded` case                                                                            | Verified in source; not a new runtime test                      |
| The confirmation carries Sellbase-owned purchase information                                                | Order number, snapshot line items and quantities, shipping message, and optional downloads/bookings in `packages/emails/src/order-confirmation.tsx` | Verified in source                                              |
| A balance payment only repeats the confirmation when it unlocks downloads                                   | The `order.paid` branch checks `balance` and newly generated links                                                                                  | Verified in source                                              |
| The existing mixed deposit/balance test expects a second message containing the newly unlocked digital link | `packages/api/test/deposits.test.ts`, “creates a balance link and records the balance once”                                                         | Existing test inspected; not rerun by this documentation change |
| Stripe TEST payments do not send automatic receipt emails                                                   | [Stripe receipts documentation](https://docs.stripe.com/receipts)                                                                                   | Verified provider behavior in documentation                     |
| Actual Stripe receipt content and delivery for this shop                                                    | No receipt was sent or inspected in this audit                                                                                                      | Unverified                                                      |

## Implementation decision

Retain the existing notification behavior. Do not add a suppression flag without an identified redundant message and evidence that its replacement meets the same customer need. Stripe receives the email address already; there is no standalone `payment.succeeded` mail to remove.

Keep the deposit confirmation, initial order confirmation, new digital-delivery message, booking details and calendar attachment, shipment/tracking update, cancellation message, and order-linked refund update. Refund notification consolidation can be evaluated after provider refund reconciliation and receipt verification pass.

## Remaining acceptance work

1. In isolated Stripe TEST QA, complete a purchase with a designated test recipient. Record the Session and PaymentIntent identifiers, mode, amount, currency and receipt recipient without copying credentials or customer personal data into public evidence.
2. Inspect the hosted receipt associated with the resulting Charge. Compare its displayed purchase details with the Sellbase order: order reference, product/variant/quantity, total, currency, shipping, tax presentation, and useful support contact.
3. If receipt email presentation must be checked, have the operator send a manual TEST receipt to the designated recipient. This verifies that message's rendering and manual delivery only; it is not proof of automatic delivery in live mode. Do not send email as an incidental test.
4. Re-run the relevant existing payment, deposit, email-rendering and durable notification tests after the integrated SDK/shipping changes. Duplicate provider events must leave one order and one initial Sellbase confirmation; a balance with newly unlocked digital grants must retain its delivery message.
5. Record successful-payment and refund receipt configuration separately. A supplied PaymentIntent receipt email affects successful-payment receipts; do not infer that refund email settings or delivery were verified.
6. Keep any live automatic-delivery check as a separate launch prerequisite. TEST QA cannot satisfy it, and this milestone does not authorize a live charge or production checkout activation.

## Completion criteria

This audit is complete when the responsibility boundary and evidence levels are recorded. Receipt replacement is complete only when a specific payment-only message is identified, equivalent provider content and delivery are demonstrated for that flow, and any opt-in suppression has regression coverage preserving fulfillment and entitlement messages. At this checkpoint there is no eligible successful-payment message to suppress.

## Deferred pricing evaluation

- **Discounts:** retain Sellbase's current authority. It applies ordered discounts, collection/product eligibility, usage rules and per-line rounding. Stripe Checkout's documented `discounts` input supports one coupon or promotion code. A future transfer needs an explicit supported policy and verified final totals; enabling promotion codes on already discounted line totals can apply an additional discount.
- **Tax:** retain the existing calculation path during this milestone. Manual Stripe Tax Rates still require the merchant/application to choose applicable rates. Automated Stripe Tax introduces separate pricing and requires a reviewed responsibility model, configuration and rounding/reconciliation tests. Do not enable `automatic_tax` or paid invoice creation here.
