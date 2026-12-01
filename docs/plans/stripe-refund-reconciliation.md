# Stripe refund reconciliation

## Scope

Reconcile signed Stripe refund events into the Sellbase ledger before Dashboard
refund initiation becomes an accepted workflow. No provider refund is initiated
by this event path. Production checkout remains closed pending acceptance.

## Implementation

1. Validate refund object identifiers, positive minor-unit amounts, currency,
   status and optional local claim binding in the Stripe adapter.
2. Retrieve current provider state outside transactions. Read a local refund
   fingerprint first and compare it again under the order lock, rejecting stale
   concurrent observations so retries fetch current state.
3. Bind by store, provider and immutable payment ID; reconcile an existing local
   claim only using its explicit ID plus matching payment and amount. Never infer
   request identity from amount or reason.
4. Serialize refund changes with refund API finalization; recompute successful
   refund totals, emit each transition once, preserve durable HTTP request hashes,
   and support failed refunds reversing previously recorded success.
5. Keep refund receipts and ledger effects transactional. Do not cancel orders,
   restock inventory or revoke fulfillment automatically.
6. Verify signed normalization, cross-store rejection, duplicates, partial/full
   refunds, pending/failure transitions, stale retrieval, provider failures, and
   webhook-before-API-response races with adapter and database integration tests.

## Rollout and acceptance

No schema change is planned. Update the connected Stripe webhook event selection
after code deployment, then run TEST-only Dashboard refund acceptance and replay
tests. Ambiguous legacy claims without an explicit binding require operator
reconciliation. TEST integration proof is required before advertising Dashboard
refund initiation as supported.

## Verification status

Implementation and tests are being prepared in an isolated fork branch. Native
Windows runtime verification is performed by the parent task; no tests are
claimed passed in this plan until that evidence is available.
