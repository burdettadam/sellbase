# 0026: Bind refund requests independently of HTTP responses

Status: Accepted

## Context

A durable pending refund protects against ambiguous provider outcomes, but it
does not identify the originating HTTP request. After a successful provider
operation and ledger commit, a detail-read or response-cache failure can remove
the HTTP idempotency claim. A retry then creates a new refund and provider key.
A worker interruption can instead leave an incomplete HTTP claim indefinitely.

Cancellation also performs its refund before its cancellation transaction. If
that later transaction fails, a retry must remember the original refund and
body even when no refundable balance remains.

## Decision

Migration 0016 adds nullable SHA-256 request-key and body hashes to refund rows.
The key digest covers the existing server-generated scope and caller key. Both
fields must be null together or contain valid digests; a partial unique index
allows only one claim per bound request. Refund RLS and server-only writes are
unchanged. Raw keys and request bodies are not stored in this binding.

Before resolving the provider, and again under the existing order lock, the
handler reads the bound refund. Success returns its amount without another
provider call. A changed body conflicts. Pending/unconfirmed outcomes require
reconciliation. Confirmed failure returns its original failure; a deliberate new
attempt needs a new key.

Only the refund route provides an incomplete-HTTP-claim recovery callback. That
callback reads the committed outcome and current order detail; it cannot reserve
a refund or invoke a provider. Other mutation routes retain their in-progress
guard. Conditional response-cache updates/deletes match the request hash and
incomplete status, preserving a response completed by a concurrent recovery.

Cancellation consults its bound refund independently of current balance or
changed options. If the refund succeeded before the cancellation transaction
failed, an identical retry uses that amount in cancellation history and events.

## Consequences

- Completed refund operations outlive HTTP-cache deletion without a second
  provider call. Bound failed or pending operations also retain their identity.
- The same key used by a different actor, route or path is a different scoped
  request. Raw JSON body hashing remains unchanged; callers must replay the same
  body representation.
- Reconstructed order detail can include later changes. Only a stored HTTP
  response is an exact response replay.
- Provider resolution stays outside the locked transaction, avoiding pool
  exhaustion when configuration lookup also requires a connection.
- A provider success whose ledger finalization failed still leaves a pending
  claim. Reconciliation and generic cancellation crash/response recovery remain
  separate work. Automatic replay is unsafe after provider idempotency retention
  expires.
- Legacy/unkeyed rows remain unbound. Deploy schema first with refund traffic
  quiesced and old owners drained; do not guess bindings or backfill them from
  amounts/reasons. Retaining columns during rollback preserves evidence, but an
  older API cannot offer this guarantee.

## Verification

Deterministic API tests inject detail-read, response-cache and post-refund
cancellation-transaction failures. Additional controls cover missing caches,
incomplete claims, late-owner cleanup, unavailable provider configuration,
body conflicts, and known failures. pgTAP tests verify binding constraints,
legacy compatibility and existing access boundaries. These use fake providers;
actual payment-provider delivery requires separate acceptance evidence.
