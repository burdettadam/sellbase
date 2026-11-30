# Refund request recovery

## Goal

Prevent a retry from creating another refund after the provider refund and local
ledger commit succeeded but loading or saving the HTTP response failed.

## Implementation

1. Reproduce detail-read and HTTP response-cache failures against disposable local
   PostgreSQL with fake providers; retain the failing baseline.
2. Add nullable hashed request identity/body fields to the durable refund claim in
   migration 0016, with paired-field checks and a unique partial index.
3. Check the binding before provider resolution and again under the order lock.
   Recover success, reject a changed body, retain pending outcomes, and require a
   new request key for another attempt after a confirmed provider failure.
4. Permit read-only recovery for the refund route when the HTTP response claim is
   incomplete. Other routes keep their existing in-progress behavior. Cache
   updates/deletes must not erase a response recovered by a competing request.
5. Preserve a cancellation's already committed refund amount when its subsequent
   cancellation transaction fails, and enforce its original body binding before
   checking the remaining balance.
6. Qualify failure, concurrency, schema/RLS and existing refund/cancellation
   behavior; qualify source and artifacts before a schema-first QA rollout.
7. Run bounded Stripe TEST refunds and exact replays with independent
   provider/database evidence, then revoke the short-lived acceptance credential.

## Boundaries

- Apply schema before the API with refund traffic quiesced and prior refund
  owners drained. Legacy/unkeyed refunds remain unbound and cannot be inferred
  safely from amount, reason or timing.
- Request identity includes the existing store, actor, route and path scope.
  Retrying requires the same actor, key and original raw JSON body.
- A reconstructed response reads current order detail. A persisted response
  retains existing exact replay behavior.
- Provider success followed by a failed ledger commit remains pending and
  requires reconciliation. This change does not automatically contact the
  provider again, reconcile pending claims, or support multi-payment refunds.
- Generic cancellation response recovery after cancellation commits remains
  outside this correction. The cancellation regression covers failure between
  the committed refund and the cancellation transaction's commit.
- Retain the additive columns on rollback; an older API does not retain the new
  recovery guarantee.

See [ADR 0026](../decisions/0026-refund-request-recovery.md).
