# Duplicate fulfillment items

## Source review finding

The fulfillment handler validates each requested quantity against the original
remaining quantity for that order item, then increments once per request entry.
Repeating the same `order_item_id` can therefore pass every individual check while
the combined quantity exceeds the pending quantity.

## Bounded correction

- Reject repeated `order_item_id` values in the shared `orderFulfill` request
  contract before the HTTP handler or business transaction runs.
- Require callers to combine a line's quantity into one entry. Keep the existing
  positive-integer and pending-quantity checks.
- Preserve omitted `items` as ship-all-pending and an explicit empty array as the
  existing handler-level no-items error.
- Update the route description and regenerate the derived API documentation.

No database migration or handler change is needed.

## Regression and qualification

Core contract tests accept distinct IDs and reject the same ID with equal or
different quantities. They also check omitted and empty `items` semantics.

The API regression reuses the paid order fixture containing three T-shirts and
one automatically delivered e-book. Requesting the T-shirt line twice with
quantities two and three must return HTTP 400 `VALIDATION_ERROR` with an `items`
issue. The complete order detail and every inventory row in the fixture store
must be unchanged. No shipment fulfillment, shipment row, fulfillment timeline
or audit entry, shipping event, or completion event may be created.

Before applying the contract correction, run the new tests against the unchanged
implementation to establish the failing regression. Then run the focused core
and API suites, typecheck, lint, formatting, and generated-document checks.
Qualification results must be recorded after execution; this plan does not claim
tests have already passed.

## Executed qualification

The regression failed on the previous contract: a three-unit physical line was fulfilled for five units and shipment effects were recorded. The corrected contract passed all 13 core API-contract tests, all eight order-action tests, and the full 326-test API integration suite. The workspace unit suites passed 360 tests with three existing CLI skips. Type, lint, documentation, formatting and API-build gates passed on Node 24.22.3 / pnpm 10.34.5. No database migration is required.
