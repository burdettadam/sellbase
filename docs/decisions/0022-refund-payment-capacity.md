# 0022 — Refund capacity belongs to each payment

Status: accepted for the bounded refund-safety correction.

## Context

An order can have a deposit, a balance and other separate provider payments.
Its remaining refundable total is not the remaining amount of any one charge.
Selecting the largest original payment also fails after that payment has been
partially or fully refunded. Stripe limits each refund to that charge's remaining
unrefunded amount.

The current handler durably claims one refund before provider I/O, leaves an
ambiguous outcome pending, and blocks another request for that order. The HTTP
idempotency wrapper removes failed request keys. Automatically sending several
provider refunds would introduce a new partial-success case: an early leg could
succeed, a later leg could fail, and a same-key retry could refund the original
requested amount again.

## Decision

Retain one provider operation per refund request. Under the existing order lock,
subtract successful refund rows from each eligible succeeded payment. Choose the
largest remaining capacity and break ties by payment UUID. Failed refunds do not
reduce capacity; the earlier pending-refund guard still blocks every new request
when any pending or unconfirmed refund exists.

Require the selected payment to cover the complete request. If it cannot,
reject with `VALIDATION_ERROR` before any new refund row or provider call. Include
`requested_amount`, order-level `refundable`, and `max_payment_refundable` in the
error details, with a hint to use separate confirmed requests within that cap.
If recorded provider capacity is zero, direct callers to reconciliation instead
of suggesting a zero-amount refund.
The same boundary applies to cancellation that requests a full refund; failed
preflight cannot cancel or restock the order.

## Consequences and remaining work

Partial refunds can use another payment after the originally largest payment
is exhausted. Successful single-payment refunds retain their response, provider
idempotency, audit/event and notification behavior. Existing pending claims and
provider failures retain their recovery semantics. No schema migration is needed.

Full automatic multi-payment refunds remain unsupported. A separate durable
operation design must bind the caller's intent to allocation/result records and
make partial success, lost responses, replay, cancellation and reconciliation
explicit. Do not build that feature as an untracked loop of provider calls or
clear pending claims to enable a retry.

This decision does not add automatic provider reconciliation or change which
payment providers the handler can operate. Local ledger capacity is not evidence
about refunds made directly in a provider dashboard; unresolved external changes
still require reconciliation.

Reference: [Stripe refund creation](https://docs.stripe.com/api/refunds/create).
