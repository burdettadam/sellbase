# 0027: Reconcile Stripe refund events against current provider state

Status: Implemented; native and hosted TEST acceptance pending

## Context

Stripe Dashboard refunds were invisible to Sellbase. The refund API reserved a
durable claim, but a lost provider response left it pending until manual
reconciliation. Adding webhooks without changing API finalization would count
the same refund twice when a webhook arrives before the create response.

Refund states are not permanently monotonic: Stripe documents failures after a
refund initially succeeds, and some methods can return to requires_action.
Neither event delivery order nor a successful browser redirect is an authority
for the financial ledger.

## Decision

Subscribe to refund.created, refund.updated and refund.failed. Verify the raw
signature before validating IDs, positive integer minor-unit amounts, currency,
status and recognized Sellbase claim metadata.

Before a webhook transaction, read the local payment/refund fingerprint, then
retrieve the current Refund with its PaymentIntent expanded. Provider I/O holds
no database connection or lock. Inside the transaction, lock the order and
compare the fingerprint again using the PostgreSQL xmin and ctid tuple version.
Every accepted provider observation updates the refund row, including unchanged
financial states, so it supersedes older in-flight reads without duplicate
timeline, audit or outbox effects. The tuple fence is independent of the
updated_at trigger's transaction-start timestamp. Physical tuple maintenance can
cause a safe retry; this fence is used only across a bounded in-flight read.
If another writer observed or changed a refund, or inserted a claim while the provider read
was in flight, reject the observation and roll back the receipt. Delivery retry
retrieves current state again.

The immutable provider payment ID, store and provider select the payment.
Metadata never selects an order. A local pending claim is recovered only through
its explicit refund ID plus matching payment, store and amount. Legacy unbound
claims are never inferred from amount or reason.

New Sellbase refund requests send their durable refund ID, store ID and customer
notification choice in provider metadata. The response finalizer and webhook
share an order-locked accounting helper. If a webhook has already bound the
claim, the later create response preserves that recorded outcome.

Every successful status change recomputes the total from successful refund rows
instead of incrementing a cached amount. Failed refunds reverse previously
recorded success. Pending/refund-capacity checks still prevent over-refunding.
Event receipt, ledger updates, timeline, audit and outbox effects commit together.

An expanded PaymentIntent store marker identifies refunds whose payment webhook
has not yet arrived; those return a retriable error. Unrelated account payments
are ignored. Provider retrieval failures are sanitized and leave no receipt.

## Durable recovery integration (schema 0017)

The combined Stripe readiness release includes main's schema 0017 recovery
context and bounded read-only worker. New refund claims retain provider, account,
mode, payment, order, currency, notification choice and actor before the original
provider POST. The official Stripe SDK sends the existing explicit idempotency
key and versioned operation metadata. Recovery only retrieves; a missing or
uncertain provider result never authorizes another POST.

For a version-1 claim, the webhook uses the same bounded `lookupRefund` proof as
the worker: account, mode, PaymentIntent and all operation metadata must match.
External Dashboard refunds and legacy rows continue through current Refund
retrieval. The order lock revalidates the complete local operation context and
tuple fingerprint before changing the ledger.

Every accepted version-1 webhook observation clears an active recovery lease in
the same refund-row UPDATE. The worker's attempt-and-lease fence then rejects
both a stale result and a stale defer. The existing xmin/ctid no-op observation
fence remains intact. A late original pending response preserves an active
worker lease; an original response never replaces an already-bound provider
state. API and worker terminal outcomes use the same accounting helper as
webhooks. Version-1 notifications and actor attribution use the durable local
choice, even if provider metadata is absent or changed.

### Integración de recuperación durable

La versión combinada requiere la migración 0017. Los reembolsos nuevos conservan
la cuenta, el modo, el pago, el pedido, la moneda y la intención de notificación
antes de llamar al proveedor. El worker y los webhooks de estas operaciones
verifican el mismo contexto mediante consultas de solo lectura. Una observación
válida del webhook invalida la concesión activa del worker; una respuesta
atrasada no puede reemplazarla ni alterar el siguiente intento. Se mantiene la
protección xmin/ctid y se comparte el cálculo financiero, la auditoría y la
cola de eventos. Los reembolsos externos del Dashboard conservan su ruta de
reconciliación y no generan un segundo correo de pago.

## Boundaries

- Reconciliation never invokes the refund-creation API.
- It does not cancel orders, restock products, revoke downloads, change bookings,
  or change fulfillment status.
- Version-1 claims preserve the merchant notification choice in the durable row;
  legacy local claims use their recognized metadata. Dashboard
  refund events do not add a second payment-only email. Failed and pending
  transitions appear in the timeline/audit as refund.updated; no new customer
  template is introduced.
- Old unbound pending claims require operator reconciliation. Changing claim
  metadata, payment identity or amount conflicts rather than reassigning money.
- The combined release requires schema 0017 and its matching API/jobs source.
  Published migrations remain unchanged; no paid Stripe capability is added.
- Webhook event registration must be refreshed after deployment. Live checkout
  and production launch remain gated on the separate readiness criteria.

## Acceptance

Adapter tests cover raw signature verification, malformed fields, recognized
refund statuses, expanded payment metadata and local claim validation.
Database tests cover partial/full and duplicate refunds, late failure, stale
provider reads, provider-read outages, cross-store rejection, missing-payment
retry, lost-create-response recovery, ambiguous legacy claims, concurrent
partial refunds, and webhook-before-response races. Combined recovery tests also
cover pending no-op observations versus stale worker success/defer, durable
notification/actor intent, and account/mode mismatch without a committed receipt.

These tests are authored, not evidence of execution. Run them on the native
Windows QA workspace, then perform a Stripe TEST Dashboard refund and replay
before describing this workflow as verified.

## Sources

- [Stripe refund lifecycle and events](https://docs.stripe.com/refunds)
- [Stripe Refund object](https://docs.stripe.com/api/refunds/object)
- [Retrieve a refund](https://docs.stripe.com/api/refunds/retrieve)
