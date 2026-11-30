# Refund payment capacity

## Confirmed defect

`refundOrder` bounds the requested amount by the order's aggregate unrefunded
amount, but selects the largest original provider payment without subtracting
that payment's successful refunds. A split-payment order can therefore refund
an exhausted payment again or ask one payment to cover more than its remaining
amount. The provider can reject that request, and the conservative exception
handling then leaves an avoidable pending claim requiring reconciliation.

## Bounded correction

- Keep the existing order lock and order-wide pending-refund guard.
- Calculate each eligible payment's remaining amount from its original amount
  minus successful refund rows. Failed refunds do not consume capacity; pending
  or ambiguous refunds continue to block another request before selection.
- Prefer the largest remaining amount, breaking ties by payment UUID, and
  require that one payment cover the whole requested amount.
- If the request needs multiple provider calls, return `VALIDATION_ERROR` with
  `requested_amount`, order-level `refundable`, and `max_payment_refundable`.
  Reject before inserting a refund claim or contacting the provider. The hint
  directs callers to separate confirmed requests within that maximum, or to
  reconciliation when recorded provider capacity is zero.
- Preserve provider call/finalization behavior, API shape, audit/events, HTTP
  idempotency, cancellation, scopes and explicit confirmation requirements.
  No schema change or provider capability change is required.

## Verification

Add focused API regressions using valid issued payment links and signed fake
provider completions. The refund facade must enforce per-payment remaining
amounts, so an oversized provider call cannot silently pass as it did with the
unbounded general fixture. Cases cover an exhausted largest payment, partial
prior refunds with a failed-refund control, unsupported full refunds through
both refund and cancellation, and deterministic tie-breaking plus replay.

First apply only the test patch to the qualified baseline and record the red
result. Then apply the implementation and run this file with existing refund
outcome, order-action, deposit and payment-outcome suites. Full project checks
follow before integration. Local fixtures do not establish actual provider
refund acceptance.

## Recorded qualification

On Node 24.22.3 / pnpm 10.34.5 with the disposable local database at schema 0015:

- The five new cases failed against qualified baseline 463f683 at the intended behavior assertions.
- The correction passed 30 focused refund, cancellation, deposit and payment-outcome tests across five files.
- The complete API suite passed 307 tests across 28 files, with no skips.
- The forced workspace unit run passed 333 tests; three existing CLI creation cases remain skipped.
- Database checks passed 171 assertions across eight files. Workspace typecheck, lint, generated-doc checks and changed-file formatting passed.

The focused cases are a subset of the full API suite. Provider facades and local fixtures do not establish actual Stripe refund acceptance, browser acceptance or hosted deployment.

## Explicit remaining work

Automatic multi-payment refund batches are not implemented here. Their first
successful leg can commit money before a later leg fails, while the current
HTTP wrapper deletes failed request keys. A safe batch needs durable operation
identity, allocation/result records, and partial-success replay/reconciliation
semantics. See ADR 0022. Existing pending claims must not be deleted or relabeled
to make retries pass.

Reference: [Stripe refund creation](https://docs.stripe.com/api/refunds/create)
limits a refund to the remaining unrefunded amount of its charge/PaymentIntent.
