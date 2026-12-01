# Stripe SDK transport migration

## Goal and scope

Replace the hand-written Stripe REST transport in `@sellbase/adapters` with the pinned official `stripe@23.2.0` client. Preserve the `PaymentsAdapter` contract, API version `2024-06-20`, existing Checkout totals/shipping/metadata, explicit idempotency keys, and webhook mapping.

## Implementation

1. Use typed SDK Checkout, refunds, PaymentIntents, accounts, and webhook endpoint methods through the Fetch HTTP client. Keep injected Fetch and WebCrypto so Node, Deno Edge Functions, and workers share the adapter.
2. Keep expiration's single five-second budget and caller cancellation across retrieve/expire/retrieve, including response bodies. Bridge its AbortSignal into the SDK Fetch transport.
3. Set SDK network retries to zero. Stripe 23.2.0 nevertheless retries ECONNRESET/EPIPE once; preserve explicit mutation keys and cover this documented exception. Durable application idempotency and unknown-outcome reconciliation remain necessary.
4. Preserve useful Sellbase authentication/validation codes with the original Stripe error as cause. Propagate rate-limit, server, malformed-response, and connection errors with their SDK type and details.
5. Remove the obsolete form encoder and its export. Keep all shipping and refund-event behavior unchanged.

## Verification

Run existing adapter tests plus focused SDK transport regressions for API/authentication headers, idempotency, retry policy, response errors, caller abort, and the aggregate expiration deadline. Run adapter and dependent API typechecks/tests in the existing native Windows workspace; no local clone, cloud execution, paid CI, or deployment.

## Status

Implementation and focused test cases are prepared. Native typecheck, after building core, found that the newest SDK Checkout type omits the pinned API's payment_method_types field. A narrow Stripe2024CheckoutParams intersection preserves the card-only wire contract; native recheck and tests remain pending. No tests have been run in the cloud editing environment. Mock provider tests do not demonstrate live Stripe or Supabase behavior.
