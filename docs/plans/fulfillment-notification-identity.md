# Fulfillment notification identity regression

## Goal

Verify that each shipment notification retains its own tracking data without depending on email delivery order.

## Change

- Resolve both shipment fulfillments and their `fulfillment.shipped` events for the test order.
- Process the second shipment event first to exercise event-specific lookup.
- Match each captured email by its event idempotency key; assert the exact recipient, order, and tracking content for both shipments.
- Leave fulfillment and notification production behavior unchanged.

## Validation

Run the focused `packages/api/test/order-actions.test.ts` against the disposable native test database, then the existing API suite required for the release. This plan does not claim execution; record the native results separately.
