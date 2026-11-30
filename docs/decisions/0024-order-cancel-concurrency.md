# 0024 — Validate cancellation while holding the order lock

Status: accepted; deterministic red-to-green regression and local qualification passed on November 30, 2026. Hosted acceptance remains separate.

## Context

Cancellation reads an order before its mutation transaction, optionally refunds
it, then locks the order to restore remaining inventory and record cancellation.
Different HTTP idempotency keys identify different requests, so they do not
serialize two concurrent cancellations of the same order.

Both requests can pass the initial open-status check. Once the first commits,
the second obtains the existing row lock and sees `cancelled`, but the handler
previously did not check that locked status. It could restore inventory again and
write duplicate timeline, audit and business events. The database transition
trigger checks changes in status, so a second `cancelled` assignment is permitted.

## Decision

Use the same cancellation eligibility check twice: before optional refund work,
and immediately after `lockOrder` in the cancellation transaction. Only `open`
and `pending_payment` remain eligible. Reject any other locked status before all
cancellation side effects with the existing `INVALID_TRANSITION` error and hint.

The first check retains early rejection before provider work. The locked check
protects the atomic inventory, grant, status, timeline, audit and outbox changes
when that earlier observation has become stale. Provider calls remain outside
this transaction. No new lock, schema migration, HTTP field or idempotency scheme
is introduced.

## Verification design

The integration regression uses the existing checkout plus signed fake-provider
fixture and a real database. A test-only proxy gates `sql.begin` for two requests
with distinct keys after both early checks have completed. The test releases the
first request, verifies its committed cancellation and restored stock, then
releases the second. Both transactions use the real `SELECT FOR UPDATE` path.

The required outcome is HTTP 200 followed by HTTP 409, original stock restored
once, the first cancellation reason preserved, and one cancellation row in each
timeline, audit and business outbox. Replaying the first key returns the stored
success without entering a third transaction. Deferred promises establish the
interleaving; elapsed time and sleeps play no part.

## Consequences and boundary

A stale cancellation cannot repeat its database side effects after another
cancellation commits. Completed orders keep the existing refund guidance, and
successful same-key replay remains the HTTP idempotency layer's responsibility.
Deploy the API correction; no data migration is required.

This change does not make the optional refund and cancellation one durable
operation. A refund can finish before a concurrent operation changes the order,
and the later cancellation can then be rejected. Recovery and coordination of
that broader provider/database workflow remain separate design work. This
regression deliberately requests `refund: false` to isolate the duplicate
cancellation effects; actual provider acceptance is a separate proof.

Reference: [PostgreSQL row-level locks](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS).
