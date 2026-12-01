# Merge durable refund recovery into Stripe readiness

## Goal

Integrate public main `3248b6c0bea86e86039bbb336c798c283ac4ac24` into the Stripe readiness feature with both Git histories preserved, preparing one QA release through schema 0017.

## Plan

1. Compare merge base `3cc684de499e69602082b481d9f52cb7178f0335`, feature, and main trees. Preserve feature-only files and copy unchanged-on-feature main additions/modifications by their Git blob identities.
2. Reconcile the three shared files (`stripe.ts`, core adapter contracts, and order actions) from both sources. Keep official Stripe SDK transport, provider diagnostics, explicit idempotency keys, hosted shipping/discount evidence, and current-state Dashboard refund reconciliation alongside durable request recovery and fenced job completion.
3. Independently review schema 0017, recovery RPC/job transitions, and interactions between both refund writers. Add focused regression coverage if integration exposes a concrete correctness risk.
4. Create a two-parent merge on the feature branch only. Hand the exact source head and decisions to the native Windows qualification workflow; do not deploy or execute hosted actions here.

## Validation gate

Native builds, typechecks, adapter/API tests, and database tests through migrations 0000–0017 must pass before artifact packaging. Existing test results apply only to their recorded source heads and are not evidence for this merge.

## Integration decisions

- Git comparison found three overlapping files: Stripe adapter, core adapter contracts, and order actions. Main-only migration/RPC/test changes remain identified by their original blobs, except the Stripe test's transport-signal assertion now checks propagated cancellation.
- Reuse the official SDK for versioned refund creation and bounded account/payment/refund reads. Preserve checkout shipping, promotion allocation, webhook mapping, and legacy refund retrieval.
- Version-1 webhook reconciliation uses durable `lookupRefund` proof and persisted notification/actor intent. The incoming worker and API share the feature's accounting helper.
- Every accepted version-1 webhook observation clears its active recovery lease while retaining the xmin/ctid observation update. Stale worker results and defers fail the existing attempt/lease fence. Late original pending replies keep an active worker lease; already-bound original replies preserve current state.
- Focused tests cover the new cross-writer races and durable identity/intent. They are authored only; native qualification remains required.
