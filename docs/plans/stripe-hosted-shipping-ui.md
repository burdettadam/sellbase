# Stripe-hosted shipping client plan

## Goal and boundary

Add the opt-in hosted shipping path to the copied React checkout, its matching Next.js example, and the framework-independent checkout element. The backend owns rate configuration, payment amounts, reservations and signed webhook reconciliation. These clients only collect contact/consent, display the current cart, and request the configured checkout mode.

## Contract

- `GET /storefront/store` exposes optional `checkout.shipping_mode`: `merchant` or `stripe_hosted`. Missing means the existing merchant flow.
- `POST /storefront/checkout` accepts optional `shipping_mode` with the same values. New clients send `stripe_hosted` explicitly only for a cart that requires shipping and uses full payment.
- Deposits and carts whose currency differs from the public store currency retain merchant shipping. Non-shipping carts do not request hosted shipping.
- The API advertises hosted mode only when the Stripe provider and a valid hosted-shipping configuration bound to the store currency are available. Clients additionally require cart.currency to equal store.currency. The API validates the requested currency independently against its frozen rate configuration.

## Implementation

1. Load store checkout settings before quoting or offering payment. The React component also renders the store's required consent.
2. In hosted mode, omit local shipping address/rate fields and requests. Tell buyers to choose delivery and enter their address on Stripe.
3. Label the displayed cart amount as provisional and explain that the final total is shown on Stripe after delivery selection.
4. Preserve email/consent requirements and submit no local shipping address or rate with the hosted request.
5. Switching to deposit restores the manual quote/address flow; switching back to full payment restores hosted shipping.
6. Keep Spanish React copy and Spanish/English web-element translations. Keep the registry and example component identical.

## Verification

Add focused web-element tests for both locales, contact/consent gating, omitted local shipping fields/quote requests, explicit hosted request payload, provisional totals, deposit fallback and mode switching, mismatched-currency merchant fallback, non-shipping carts, and absent/merchant mode compatibility.

Run web tests, affected typechecks/builds and formatting in the existing native workspace after integrating the backend contract. Inspect the React checkout in the native app or browser for hosted full payment, deposit fallback and consent. No Stripe payment, email, production setting or paid capability is changed by these client tests.

## Current evidence

The client implementation and focused web-element tests have been added. The registry and Next.js example are identical. No tests or builds have run in this branch's authoring session; the new optional API contract must be integrated before typechecking. Native commands and their results must be recorded by the integrating task.
