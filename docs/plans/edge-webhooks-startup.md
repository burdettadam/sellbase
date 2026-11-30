# Edge webhook database startup

Status: implemented and locally qualified; hosted artifact acceptance pending.

## Observed problem and boundary

A Stripe TEST delivery timed out at the provider while its webhook invocation
continued and eventually returned HTTP 200 after 77,039 ms. A separate automatic
retry returned HTTP 200 in 2,517 ms and completed the order first. The two workers'
reported boot times were 210 ms and 181 ms. These observations establish a long
invocation, but do not locate the wait within the handler or prove a database,
driver or runtime cause.

The API already resolves its existing store lookup during module initialization
([ADR 0023](../decisions/0023-edge-api-startup.md)). Apply that bounded lifecycle
pattern to the webhook entrypoint as a candidate mitigation. Verify total hosted
invocation latency separately; moving work into startup is not itself proof that
the provider timeout is fixed.

## Implementation

1. Construct the webhook dependencies once.
2. Await their existing `storeId()` lookup before constructing the webhook app
   and calling `Deno.serve`.
3. Catch a failed startup lookup without logging the raw error. The existing
   dependency cache saves only successful results, allowing a later request to
   retry after store creation or connection recovery.
4. Pass those same dependencies into the unchanged webhook router.

The installer deploys functions before it creates the store. A missing store must
therefore not make module initialization fatal. No provider secret is read by
startup, and no order, payment, notification or webhook receipt is created.

Keep API and jobs entrypoints, connection options, pool size, driver, dependencies,
schema and business handlers unchanged. See
[ADR 0025](../decisions/0025-edge-webhooks-startup.md).

## Availability and signature boundary

The HTTP handler is registered only after the initial store lookup settles. A cold
request, including an unsigned request, can therefore wait for that initial
connection attempt or its timeout. This is an explicit availability tradeoff.

Once serving, the existing missing-signature guard still rejects an unsigned
Stripe request before any additional store or secret lookup, body read or
transaction. A present header continues through the existing configuration checks
and full provider signature verification. The startup lookup does not authenticate
a webhook.

## Deterministic regression

Exercise the real Edge entrypoint, adapter factory, dependency cache and webhook
router with only `createSql` mocked. Use deferred promises rather than elapsed
time to establish ordering.

- Hold the first store lookup pending. Import must not finish or register the
  handler until it settles. After release, reuse the same client and cached store.
- Return no store during startup. The handler must still be registered and reject
  an unsigned request without more SQL. A later request with a present signature
  header must retry store resolution after the fixture creates the store.
- Reject startup with an error containing synthetic sensitive connection text.
  It must not be logged or prevent serving and a later store retry.

Present-header fixtures return no configured payment secret, so they stop at the
existing HTTP 400 `VALIDATION_ERROR` before signature verification or provider I/O.
They establish cache/retry behavior, not authentication or payment acceptance.
The existing signature-guard and signed-event integration tests cover their own
boundaries.

## Qualification

Run the new startup file alone against the unchanged entrypoint and retain the
three expected failures before applying the implementation. Then run:

```bash
pnpm --filter @sellbase/api exec vitest run test/edge-api-startup.test.ts test/edge-webhooks-startup.test.ts test/webhook-signature-guard.test.ts
```

Required local qualification uses the existing pinned working environment and a
disposable local database: the full API integration suite, unit suite, database
assertions, workspace typecheck and lint, generated documentation checks,
changed-file formatting and API build. Record commands, runtime versions, pass
counts and any unavailable gate rather than describing an unrun gate as passed.
Browser E2E requires its configured local gateway/Auth/Storage/Edge/playground
stack; document the actual result or limitation.

Deploy only the rebuilt webhook artifact to QA after source review and local
qualification. Verify deployment source/version and total cold delivery latency
with the uninstrumented artifact. A bounded signed TEST event and its duplicate
must preserve one receipt, order and payment, single stock consumption and no
duplicate business/notification effects. Keep routing restoration evidence and
provider/installation identifiers in private operational records.

Repeat or broaden tests only to resolve a remaining observed risk. Pool expansion,
later reconnect behavior and the internal cause of the original delay remain
outside this startup-order regression.

## Source qualification

The new webhook-startup regressions failed in all three cases on the unchanged
entrypoint, then passed with the implementation. The focused API-startup, webhook-startup and signature-guard run passed all
14 tests. The other completed gates passed: 333 unit tests with three existing
CLI skips, 171 database assertions, workspace typecheck, lint, generated-document
checks, changed-file formatting and API build.

The initial full API run passed 313 tests and failed one existing outbound-webhook
fixture assertion. Read-only inspection showed that an earlier product event in
the shared test store had a creation timestamp later than both the new endpoint
and its own processing timestamp. It therefore qualified for delivery to that
endpoint, and the test's last-delivery assertion selected the earlier product.
Both deliveries existed; the intended product had the expected first failed
attempt. This establishes the fixture mismatch and nonmonotonic timestamp ordering,
but does not diagnose the underlying clock behavior. The worker and fixtures were
left unchanged.

The unchanged complete settings-file rerun: 12 tests passed in one file.
The unchanged full API rerun: 314 tests passed across 30 files, with zero skips.
Retain the initial failure and diagnostic evidence alongside those results. Both complete reruns passed.

These local results establish initialization ordering, cache reuse and retry
behavior. They do not establish a hosted latency improvement; acceptance of the
actual rebuilt webhook artifact remains separate.

Qualification used Node 24.22.3 and pnpm 10.34.5 with the existing disposable local
database. Browser E2E was not rerun: its separate local gateway, Auth, Storage,
Edge and seeded playground stack was not configured for this qualification.
