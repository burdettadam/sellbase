# Stripe-hosted shipping

This optional mode lets Stripe Checkout collect the recipient address and offer one to five fixed delivery choices. Existing stores and clients continue using merchant shipping until both the store setting and request mode opt in. Production activation is a separate decision.

## Configure a store

Use the authenticated store settings API/MCP with settings:write. These amounts are synthetic examples in the store currency's minor units, not recommended merchant prices:

```json
{
  "settings": {
    "checkout": {
      "stripe_hosted_shipping": {
        "currency": "USD",
        "allowed_countries": ["US"],
        "options": [
          { "id": "standard", "label": "Standard delivery", "amount": 500 },
          { "id": "free", "label": "Free delivery", "amount": 0 }
        ]
      }
    }
  }
}
```

The initial opt-in accepts US delivery only. The existing order address schema requires a city and postal code; broader destinations require country-aware validation and separate hosted acceptance before being added. Each choice is bound to the configured currency. Carts using another currency retain merchant shipping. Use merchant shipping for destination-dependent prices, pickup without an address, or carrier quotes.

GET /storefront/store exposes checkout.shipping_mode = stripe_hosted only when configuration and a capable Stripe adapter exist. Updated React and web-component checkouts send shipping_mode = stripe_hosted for a shipping cart with full payment. A custom storefront can send that field with email, cart_token, success_url and cancel_url. Do not present a provisional cart amount as the final delivered price: the buyer chooses delivery and sees the final amount on Stripe.

Omitting shipping_mode retains the existing merchant address/rate flow. Deposits require merchant shipping. Digital-only carts do not collect shipping. Set stripe_hosted_shipping to null to disable new hosted checkouts; in-flight sessions retain their frozen options and can still reconcile.

## Financial and fulfillment boundary

Sellbase computes discounts and local tax for each option before creating the provider session. Stripe receives final shipping charges and already-priced merchandise lines. For exclusive local tax, the fixed delivery charge includes the exact difference in total tax from adding delivery, including rounding. Stripe Tax and provider promotion codes remain off; they must not be applied a second time.

The signed paid session must match the stored checkout, provider session, currency, allowed destination, immutable rate binding, merchandise subtotal and selected final total. The server retrieves the selected Stripe rate through the SDK and validates its store/checkout/option metadata. Address and monetary snapshots are committed with order placement and the webhook receipt. The selected delivery snapshot is also stored under order.metadata.shipping_selection.

This does not buy a label, promise a shipping date, release production capacity, replace inventory reservations, or activate live payments. Carrier tracking and order/fulfillment messages remain Sellbase responsibilities.

## Acceptance before enabling a shop

1. Run affected core, adapter, API, web-component, type and build checks.
2. In isolated QA using Stripe TEST, complete paid and zero-cost delivery choices and verify the exact address/option/order totals.
3. Replay a delivery and a distinct completion event; verify one order, one payment and one inventory consumption.
4. Verify missing/changed rate, address, country, subtotal, total and currency are rejected with no committed receipt or order effect.
5. Verify a lost creation response or rate lookup failure retains inventory and recovers on a valid retry.
6. Verify merchant shipping, digital delivery and service deposits still work.

Unit/integration fixtures establish code behavior. A hosted TEST purchase remains a separate acceptance gate. TEST does not prove automatic live receipt delivery; see ADR 0029.

## Español

Este modo opcional permite que Stripe Checkout recopile la dirección y presente entre una y cinco tarifas fijas. Las tiendas y clientes existentes conservan el envío gestionado por la tienda mientras no activen la configuración y envíen shipping_mode = stripe_hosted.

Las tarifas deben ser válidas para todos los países permitidos. Para tarifas por destino, recogida sin dirección o cotizaciones de transportistas, conserve el flujo de la tienda. Los anticipos también usan ese flujo. Los carritos solo digitales no recopilan envío.

Sellbase calcula descuentos e impuestos locales antes del pago y conserva una instantánea por opción. Stripe recibe importes finales; Stripe Tax y los descuentos del proveedor permanecen desactivados. El servidor valida el evento firmado, la sesión, la moneda, la tarifa, el país, la dirección y el total antes de crear el pedido. No se compran etiquetas ni se activan pagos reales.

Antes de activar una tienda, ejecute las pruebas y una compra alojada en Stripe TEST, verifique dirección/importes y repita eventos para demostrar que no se duplican pedidos, pagos ni consumo de inventario. Las pruebas TEST no demuestran el envío automático de recibos en producción.

## Provider references

- [Create a Checkout Session](https://docs.stripe.com/api/checkout/sessions/create)
- [Checkout Session at API 2024-06-20](https://docs.stripe.com/api/checkout/sessions/object?api-version=2024-06-20)
- [Retrieve a shipping rate](https://docs.stripe.com/api/shipping_rates/retrieve)
