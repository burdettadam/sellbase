# Server-calculated totals for shipping options

Status: public implementation verified on 2026-12-01 against baseline
`5a77df557253b6bfd19232cf7e8e60d2f4d03c27`. Private storefront integration and
hosted acceptance remain separate gates.

Verification recorded six API quote tests, fourteen contract tests and nine
React hook tests passing. The full API suite passed 345 tests in 33 files; the
workspace run passed 363 tests with three existing CLI `create` tests skipped.
Those CLI tests skip when packaged example assets are absent and remain
unqualified. Types, lint, documentation generation and documentation
consistency checks passed.

The initial native formatting check reported 383 paths; its failure is retained.
The canonical source check and `prettier --check . --end-of-line auto` passed
after a table-padding-only correction to ADR 0018. Unrelated checkout files
retained their original line endings. The final API build passed against the
unchanged implementation and test files.

## Problem and scope

Cart totals are computed without shipping. A storefront that adds a selected
rate to the cart total still displays item-only tax and can miss shipping tax or
free-shipping discounts. A 34,900 item plus 9,900 shipping at an inclusive tax
rate of 1,600 basis points has cart tax of 4,814, but the complete 44,800 checkout
includes 6,179 tax. These amounts are integer minor units. Rounded cart tax
does not identify the tax settings or whether shipping is taxable.

Expose optional full-payment totals on each response rate from the existing
shipping quote route. Compute every option with the same `calculateTotals` input
used for the cart, adding only that option's shipping amount. Reuse one loaded
pricing context rather than reloading database rows for each option. Keep
checkout recomputation authoritative. Cancel in-flight and invalidate cached
shipping quotes when `useCart` receives a cart mutation result, so active
previews refresh with it even if their first request has not completed yet.

No tax/shipping settings, provider charging logic, reservation behavior,
payment/webhook behavior, database schema or atomic download handler changes.

## Regression-first verification

1. Apply only the new API regression file, the core response compatibility test
   and the React shipping-cache test changes to the qualified baseline. Record
   failures for absent per-rate totals, dropped contract fields and the stale
   shipping option after a cart mutation.
2. Apply implementation. Verify inclusive and exclusive tax, shipping excluded
   from tax, a free-shipping discount, a second pickup option and digital-only
   behavior. Compare quoted monetary fields with the actual checkout snapshot
   under unchanged inputs; quote-only calls must not reserve stock, create
   checkout sessions or call the payment provider.
3. Run API, React and contract suites, workspace types/lint, regenerated docs,
   formatting and API build on the authorized remote workspace.
4. Integrate the reviewed source into the private storefront, run its component
   regression and required test/build gates, then verify the QA checkout's
   selected-rate summary without requiring another payment.

Optional response fields preserve compatibility with older responses and
clients. They are estimates at quote time and are not a reservation or price
lock. Full-payment preview intentionally omits `deposit_amount`; deposit charging
remains in the existing checkout path. See ADR 0028 for the boundary.
