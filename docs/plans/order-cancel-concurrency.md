# Order cancellation concurrency

## Source review finding

The cancellation handler checks the order status before opening its mutation
transaction. Two requests with different HTTP idempotency keys can both observe
an open order. After the first cancellation commits, the second locks the now
cancelled row but does not revalidate its status before restocking and recording
another cancellation. The database transition trigger allows an unchanged status,
so setting `cancelled` again does not undo those repeated effects.

## Bounded correction

- Keep the early status check before an optional provider refund.
- Apply the same eligibility check again immediately after the transaction locks
  the order, before inventory, digital grants, status, timeline, audit or events.
- Preserve the existing `INVALID_TRANSITION` response and completed-order hint.
- Keep provider I/O outside the cancellation transaction. No schema, API contract,
  authorization, confirmation or HTTP idempotency change is needed.

See [ADR 0024](../decisions/0024-order-cancel-concurrency.md).

## Deterministic regression

Reuse the existing paid physical-and-digital order fixture. Send two cancellation
requests with distinct keys and `refund: false`. A test-only SQL proxy pauses each
request just before its real transaction, after its early status check. Confirm
that both reached that point while the order is still open. Release the first,
observe its committed cancellation and restored stock, then release the second.
This forces a stale successful precheck followed by a locked cancelled row without
sleeps, polling, fake database rows or changes to production code for the test.

Expect one successful cancellation and one HTTP 409 `INVALID_TRANSITION`, one
restock, and one cancellation entry in each timeline, audit and business outbox.
Replay the successful request with its original key and body to confirm that the
HTTP replay still succeeds without another transaction or side effect.

## Qualification status

Qualified on November 30, 2026 against source baseline
`c0ceeef26fec06d1e35a594adf4128945563cfc7`, using Node 24.22.3 and pnpm 10.34.5
on Windows with a disposable local PostgreSQL database.

- The regression failed on the unchanged handler: both requests returned success,
  stock reached 23 instead of 20, and cancellation timeline, audit and business
  outbox counts were two instead of one.
- With the correction, the focused regression passed and all 18 related
  order-action/refund tests passed.
- Full qualification passed: 311 API tests; 333 unit tests with three existing
  CLI skips; 171 database assertions; workspace typecheck, lint, generated-doc
  checks, changed-file formatting and API build.
- A separate source review confirmed the change remains within the existing
  cancellation transaction. Hosted acceptance is still a separate gate.

This regression concerns cancellation database effects after a stale status read.
It does not establish actual provider behavior or introduce a durable operation
joining optional refunds and cancellation. That broader coordination remains
separate work.
