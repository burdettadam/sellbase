# Stripe refund provider wiring

## Scope

Integrate the separately reviewed refund normalization contract into the official Stripe SDK adapter: subscribe to refund events, dispatch them before Checkout parsing, send optional durable refund/store/customer-notification metadata, and expose a read-only refund retrieval with expanded PaymentIntent.

## Constraints

The helper and core/API changes remain owned by the refund integration commit and are not copied into this branch. This phase performs no real refund, subscription change, deployment, or paid CI. Keep older refund callers valid when optional metadata is absent.

## Verification

Add SDK transport tests for both notification booleans, omitted metadata, a read-only expanded retrieval, refund dispatch, and webhook subscriptions. Run native checks only after integrating core and helper changes.

## Related compatibility fix

Native typecheck of the SDK migration found that Stripe 23.2.0's newest Checkout create type omits the pinned API 2024-06-20 `payment_method_types` field. Add a narrow, named legacy parameter intersection retaining the existing card-only request; keep API and payload behavior unchanged. Tests are pending native execution after this fix.
