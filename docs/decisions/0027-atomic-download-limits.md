# 0027 — Claim digital download allowances atomically

Status: implemented and locally qualified on 2026-11-30; based on
7f6facac0cdb46086f1e4d1984721f39747470fe. QA rollout and hosted acceptance
remain pending.

## Context

SPEC §9 requires digital grants to respect download limits and expiry. The
download route currently reads eligibility, increments downloads_used in a
separate unconditional statement, then asks Storage for a five-minute signed
URL. Two requests can both observe the last available allowance and each
increment it, receive a redirect and leave the counter above its limit.

## Decision

Keep the initial token/store-scoped lookup and its existing errors. Claim the
allowance with one UPDATE whose predicate contains the grant id, store id,
token hash, unexpired condition and either an unlimited grant or a remaining
download. Increment and eligibility are evaluated together; RETURNING identifies
the successful claim. Only that request can call Storage and return a redirect.

At PostgreSQL's default Read Committed isolation, an UPDATE that waits for a
competing updater rechecks its WHERE condition against the updated row. Thus
only one of two requests can consume a limit-one grant. Unlimited grants
continue incrementing once per accepted request.

If the claim updates no row, re-read the scoped grant. Missing/replaced tokens
retain HTTP 404 NOT_FOUND. Expired grants retain HTTP 403 FORBIDDEN and expiry
takes precedence over an exhausted limit. Exhausted grants retain the existing
HTTP 403 limit message. If another operator changes the grant back to an
eligible state between those statements, reject that request with HTTP 403 and
a retry hint; never sign a URL without a successful claim.

The guarded update also rechecks expiry after the earlier eligibility read.
Expiry uses the database clock at the claim statement, as the existing route
does for its reads. No new runtime clock, schema, endpoint contract, dependency
or provider operation is introduced.

## Signing failures and delivery boundary

Preserve the existing count-before-signing policy. The successful allowance
update commits before the external Storage call. A signing exception produces
the existing HTTP 500 INTERNAL_ERROR response and leaves the claimed allowance
consumed. A retry of a limit-one grant therefore receives the normal exhausted
response. A lost HTTP response also does not restore the allowance.

This policy avoids holding database connections/row locks across external IO,
minting signed URLs for losing requests, or adding compensating counter writes
whose outcome could race other requests. A policy that retries or refunds
failed signing attempts would need a separate durable operation design.

The counter represents accepted download-link consumption attempts, not
confirmed file transfers. The underlying signed URL retains its existing
300-second lifetime and may be reused during that lifetime. This correction
does not make Storage URLs single-use, confirm browser receipt or bytes read,
or revoke URLs that have already been issued.

## Verification design

Use the existing API app, real disposable local PostgreSQL database and fake
payment, notification and Storage adapters. Create the grant through the normal
checkout, verified fake-provider payment and jobs path.

A test-only SQL proxy pauses each consumption UPDATE after both requests'
eligibility reads have completed. While both wait, verify downloads_used is
zero. Release both actual SQL statements together and require one 302 and one 403,
downloads_used one, one Storage signing call, no Location header on the denied
response, a non-consuming limit_reached information response, and a denied retry
with no further effects. The prior handler deterministically permits two 302
responses, two increments and two signing calls in this interleaving.

Additional cases cover unlimited concurrent requests, initially missing,
foreign-store, expired, exhausted and expired-plus-exhausted grants, expiry and
deletion after the initial read, and a signing failure followed by an exhausted
retry. Deferred promises establish ordering; a bounded barrier timeout and
finally cleanup prevent a missing gate from hanging the suite.

## Rollout

The remote operator retained the expected red regression on the unchanged base:
two 302 responses, downloads_used two and two Storage signing calls. With the
correction applied, all ten new cases passed within the 30-test focused run;
the full API suite passed 339 tests across 32 files. Typecheck, lint,
documentation checks, changed-file formatting and the API build also passed.
The earlier same-base unit result of 360 passed and three existing skips was
retained without rerunning the unit suite. Exact timing, runtime and red-log
identity are recorded in the [qualification plan](../plans/atomic-download-limits.md).

QA deployment and hosted acceptance have not yet been completed. Deploy the
qualified QA API before the controlled download proof and retain its exact
source/build/readback identity. No migration or jobs/webhook deployment is
required. Mixed deployments that still serve the old handler remain vulnerable
until old in-flight requests have finished.

References:

- [SPEC §9](../../SPEC.md#9-entrega-fulfillment)
- [PostgreSQL 15 Read Committed](https://www.postgresql.org/docs/15/transaction-iso.html#XACT-READ-COMMITTED)
- [PostgreSQL 15 UPDATE RETURNING](https://www.postgresql.org/docs/15/sql-update.html)
