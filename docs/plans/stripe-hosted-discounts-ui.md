# Stripe-hosted discount UI adoption

## Goal and contract

Adopt the combined Stripe shipping and promotion-code release in the reusable React registry, its exact Next.js example copies, and the web components. Checkout requires both `store.checkout.discount_mode` and `cart.discount_mode` to equal `stripe_hosted`, full payment, and matching cart/store currency before sending `discount_mode: stripe_hosted`. Missing or unsupported capability retains merchant discounts. The server owns eligibility and money.

## Implementation

1. Keep email, consent, shipping-mode selection and deposit/full-payment controls. Show Stripe promo-code instructions when eligible; explain that Stripe codes apply to full payments. Do not send a promo-code string from the browser.
2. In cart discount controls, use the authoritative cart flag to hide local apply input and guard programmatic local submission. Preserve removal of existing codes so stale carts can recover.
3. Show provisional totals whenever Stripe will choose shipping or accept codes, and label potentially changing included tax as estimated. The final-total message must apply to both delivery and promotions.
4. Keep registry/example copies identical. Add Spanish and English web-component copy.
5. Add focused actual DOM/request tests for eligible, legacy, unsupported currency, deposits, independent shipping/discount capabilities, preserved code removal and blocked local apply.

## Verification and release boundary

The source-editing agent will not run tests. The release owner runs affected typechecks, native web tests, example/docs consistency and builds against the combined core/API/adapter revision, then qualifies the bounded hosted Stripe TEST flow. Tests and source completion do not open production checkout or enable Stripe Tax. No schema, secrets, deployment flags, public main branch or paid CI changes are included.

## Español

Los componentes solo delegan los códigos a Stripe cuando la tienda y el carrito anuncian compatibilidad, la moneda coincide y se paga el total. Los anticipos y carritos incompatibles conservan el flujo de la tienda. Se oculta la entrada local en carritos compatibles, se bloquea su envío programático y se conserva la opción de quitar códigos existentes. Los importes se muestran como provisionales y el servidor valida la elegibilidad y los importes. La aceptación alojada en Stripe TEST y la apertura de ventas siguen siendo etapas separadas.
