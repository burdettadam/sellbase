# Atomic digital download limits

## Finding and bounded correction

The public download route reads grant eligibility and increments downloads_used in separate statements. Two requests can both observe one remaining download and both receive redirects. SPEC §9 requires grants to respect their limits and expiry.

Keep the existing token/store lookup and early error responses. Replace the unconditional increment with a single guarded PostgreSQL UPDATE that rechecks expiry and remaining allowance while incrementing and returns the claimed grant id. Only a successful claim may call Storage signing or return HTTP 302. If the update claims no row, re-read the scoped grant to retain the missing/expired/exhausted error classification. No schema, route contract, dependency, client or worker change is needed.

Preserve the existing count-before-signing policy for this correction. A committed claim remains consumed if signing throws or the HTTP response is lost. Do not hold a transaction open across Storage, decrement the counter on an ambiguous failure, or retry a failed consumption automatically. Document this policy and the short-lived signed URL boundary in an ADR.

## Regression design

Add API integration tests against the existing disposable local PostgreSQL database and fake provider/storage adapters. A test-only SQL proxy pauses the two consumption updates after both eligibility reads have passed. Confirm downloads_used is zero while both wait, release both updates, and require exactly one 302, one 403, one increment and one signing call. The same test must fail on the old handler with two 302 responses and downloads_used two. No sleep or mocked SQL result may establish the interleaving.

Also verify unlimited grants, rejection without Storage calls for already invalid/expired/exhausted/foreign-store grants, expiry or deletion between the first read and claim, and the documented signing failure behavior. Assert that the information endpoint remains non-consuming and that the denied response exposes no signed URL.

## Qualification, owned by the remote operator

Apply the new test only on the exact base and retain the focused failing regression. Apply the handler correction, run the focused suite plus purchase/storefront integration coverage, then the full API integration suite, typecheck, lint, formatting, documentation checks and API build. Use the approved disposable local database and fake adapters; do not point these tests at hosted QA or production.

## Recorded local qualification — 2026-11-30

The remote operator ran the regression on the unchanged handler at base 7f6facac0cdb46086f1e4d1984721f39747470fe between 22:14:42 and 22:14:45 UTC. The expected red result was observed: both concurrent requests returned 302, downloads_used became 2 and Storage signing ran twice. The focused command reported one failed case and nine skipped cases. The retained red log is 7,149 bytes with SHA-256 6c42c26cebd116e0a970fa42484eebed9bac0ad1a74b64112de5983c1bd0f505.

After applying the correction, qualification completed from 22:15:20.645 to 22:16:26.008 UTC on native Windows with Node 24.22.3, pnpm 10.34.5 and the disposable local database on port 55422. The focused download, purchase and storefront suites passed 30 tests across three files, including all ten new download cases. The full API suite passed 339 tests across 32 files. Workspace typecheck, lint, documentation checks, formatting for the changed files and the API build passed. The earlier same-base unit result of 360 passed and three existing skips, recorded at 21:37 UTC, was retained; that suite was not rerun for this API-handler-only correction.

These are local integration and workspace results with fake provider adapters. QA API deployment and hosted download acceptance remain pending. Redeploy only the qualified QA API for the controlled hosted proof; no migration or worker/webhook deployment is required by this change. Retain the deployed source/build/readback identity before running the real Storage download proof.
