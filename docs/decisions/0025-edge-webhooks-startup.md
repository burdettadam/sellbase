# ADR 0025: Resolve the webhook store during Edge module initialization

Status: implemented and locally qualified; hosted artifact acceptance pending.

## Context

A provider timed out waiting for an initial Stripe TEST webhook delivery. The
corresponding Edge invocation eventually returned HTTP 200 after 77,039 ms, while
a separate automatic retry returned HTTP 200 in 2,517 ms and completed the order
first. Boot events were short, but no phase instrumentation located the remaining
wait. A first-connection wait is a testable hypothesis, not an established cause.

The API already awaits its existing `storeId()` lookup before serving
([ADR 0023](0023-edge-api-startup.md)). That correction deliberately excluded
webhooks pending their own evidence. This decision applies the same bounded
startup pattern to the now-observed webhook boundary, with its own qualification.

The CLI deploys functions before creating the store. A failed lookup cannot be a
fatal boot requirement, and raw connection errors may contain sensitive details.

## Decision

Create webhook dependencies once. Await their existing `storeId()` lookup during
module initialization, catch a failure without logging it, then construct and
serve the existing webhook app with those same dependencies. Successful store
resolution is cached by the existing dependency implementation; failures remain
uncached and requests can retry.

Only the webhook entrypoint's initialization order changes. No query text,
connection option, timeout, driver or dependency change, schema migration, provider
secret lookup, authentication rule or business-handler change is introduced.
API and jobs startup remain unchanged.

## Consequences

- A successful lookup makes the initial connection and cached store available
  before the webhook HTTP handler is served.
- Missing-store and connection failures do not prevent serving once the startup
  attempt settles. A later request can resolve the store without a module restart.
- Every first response can wait for the startup lookup, including rejection of an
  unsigned webhook. During an outage it can wait for the initial connection
  timeout. This is an explicit availability tradeoff.
- After startup, the missing-signature guard adds no store/secret lookup, body
  read or transaction. Present headers still require the existing configuration
  checks and full raw-body provider verification.
- Startup creates no provider session, webhook receipt, order or notification,
  and logs no caught initialization error.
- Local tests establish lifecycle order, cache reuse and failure retry. Only
  hosted acceptance of the actual built artifact can establish its effect on
  total cold-delivery latency. No claim is made about the underlying cause or
  guarantees for pool expansion and later reconnections.

## Verification and rollout

Use deferred database results through the real entrypoint and dependencies for
the startup ordering regression. Also exercise missing-store installation order
and a synthetic connection error with a successful later retry. Retain the red
run against the previous entrypoint and the green run with this change.

Run the focused and repository gates in the
[implementation plan](../plans/edge-webhooks-startup.md), then build and qualify
the webhook-only QA deployment. Verify a signed TEST delivery and duplicate
without repeated order, payment, inventory or notification effects, and measure
total invocation time. No schema update or API/jobs rollout is required.

Source qualification passed; the [implementation plan](../plans/edge-webhooks-startup.md#source-qualification) records the red/green regression, actual gate results, retained initial fixture failure and unchanged reruns. Hosted latency acceptance remains separate.
