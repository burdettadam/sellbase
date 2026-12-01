# ADR 0029: Keep Stripe receipts and Sellbase order messages distinct

**Status:** Accepted for the current implementation milestone  
**Date:** 2026-12-01

## Context

ADR 0018 proposes delegating payment-only receipts to Stripe and suppressing duplicate Sellbase mail only after verifying the replacement. A source audit at `3cc684de499e69602082b481d9f52cb7178f0335` found that the Stripe adapter already passes `payment_intent_data.receipt_email`, while Sellbase's job handler does not generate a standalone `payment.succeeded` notification.

The existing `order_confirmation` is also an order and delivery message. It carries the Sellbase order number, snapshot item/variant quantities and amounts, a physical shipment message, and, when applicable, digital download grants and booking details with calendar attachments. A completed balance payment is already excluded from another confirmation unless it unlocks digital downloads. The refund template includes the Sellbase order reference; its equivalence to Stripe refund mail has not been established.

Stripe's current documentation distinguishes receipt creation, receipt email and paid invoices. Test payments do not trigger automatic receipt email. A manual test receipt can verify presentation and that manual send, but cannot establish live automatic-delivery behavior. One-time paid invoice creation is separately priced.

## Decision

Stripe owns the provider's payment/refund receipts. Sellbase retains messages concerning its order and fulfillment state. Preserve the current runtime behavior; do not introduce a general “Stripe receipts enabled” switch that silently removes order confirmations.

| Message or function                                            | Responsibility                                                                        |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Provider proof of successful payment and provider receipt      | Stripe                                                                                |
| Separate Sellbase `payment.succeeded` email                    | None currently; do not add a duplicate                                                |
| Initial order confirmation and order reference                 | Sellbase                                                                              |
| Deposit confirmation and booking details                       | Sellbase                                                                              |
| Balance payment with no new digital delivery                   | No repeat Sellbase confirmation under the current jobs rule                           |
| Balance payment unlocking downloads                            | Sellbase, including the new grant links                                               |
| Shipping/tracking, cancellations and booking changes/reminders | Sellbase                                                                              |
| Order-linked refund update                                     | Retain Sellbase until refund reconciliation and notification equivalence are verified |
| Inventory, entitlements, production promises and order state   | Sellbase; a receipt does not perform these operations                                 |

A future suppression mechanism must be opt-in and scoped to a demonstrated payment-only message. It must preserve useful order references, delivery instructions, grant links, booking data and attachments. It must never use the presence of `receipt_email`, a successful payment webhook, or a TEST receipt as proof that an automatic live email reached the recipient.

Do not add paid invoice creation, Stripe Tax, a custom checkout domain or a live payment for this milestone. Manual receipt sending is a separate operator action, not an implicit side effect of testing.

## Acceptance and evidence

Follow [the receipt acceptance plan](../plans/stripe-receipt-ownership.md). The current checkpoint verifies the source-level boundary and the documented provider contract. Actual shop receipt contents, refund receipt delivery and live automatic email delivery remain unverified.

The existing deposit regression in `packages/api/test/deposits.test.ts` covers one initial booking confirmation, a single recorded balance payment despite replay, and the later download-bearing confirmation. It was inspected but not rerun for this documentation-only decision. No dedicated existing assertion proving that `payment.succeeded` alone queues no email was identified in the inspected jobs tests; that conclusion comes from the handler's event dispatch.

This decision refines the receipt acceptance language in ADR 0018: isolated TEST QA can verify request fields, hosted receipt contents and an explicitly initiated manual receipt. It cannot prove automatic live receipt delivery.

## Consequences

There is no notification code deletion in this milestone. This preserves customer delivery information and the durable outbox. Where a Stripe receipt and Sellbase order message both arrive, they have separate purposes. Future consolidation should be based on measured content overlap and a supported recovery path, not only on the fact that both messages follow a payment.

Pricing authority is also unchanged. The current local discount/tax implementation has assumptions that must be redesigned before Stripe can own those calculations; see the plan's deferred evaluation.

## References

- [Stripe receipts and paid invoices](https://docs.stripe.com/receipts)
- [Create a Checkout Session — discounts and receipt email](https://docs.stripe.com/api/checkout/sessions/create)
- [Stripe manual tax rates](https://docs.stripe.com/tax/tax-rates)
- [Stripe Tax pricing](https://stripe.com/tax/pricing)
- [Current pricing rules](0002-pricing.md)
- [Proposed Stripe-hosted shipping and receipt boundary](0018-stripe-checkout-shipping.md)
