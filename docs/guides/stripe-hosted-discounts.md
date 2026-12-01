# Stripe-hosted promotion codes

## English

This opt-in lets a buyer enter an eligible promotion code on Stripe Checkout. Stripe owns the connected account's code eligibility, redemption limits and discount calculation. Sellbase owns the order, original quantities, fulfillment, local tax snapshot and refund ledger. The connected Stripe account is the discount authority: review its active eligible codes before enabling this setting, especially when multiple stores share an account.

Enable `settings.checkout.stripe_hosted_discounts: { "currency": "USD" }` through the existing authenticated store settings endpoint. Use the store's actual default currency. Missing or `null` keeps merchant discount behavior. This is independent of `stripe_hosted_shipping`; a supported checkout may use either hosted delivery, an already selected merchant rate, or no shipping.

The server advertises `store.checkout.discount_mode: "stripe_hosted"` only with compatible settings and the updated Stripe adapter. A cart advertises the same mode only when it has 1–100 lines, matching configuration/store/cart currencies, no entered Sellbase code, no applied Sellbase automatic or code discount, and inclusive local tax or a zero tax rate. An applied free-shipping rule counts even when it discounts zero cents. Both capabilities must be present, and the buyer must use full payment, before the storefront requests `discount_mode: "stripe_hosted"`.

The buyer sees preliminary totals and estimated local tax before redirect. Stripe shows the final amount after code entry and delivery selection. Storefronts keep removal of existing local codes available, hide local code entry for eligible provider-discount carts, and retain merchant checkout for deposits and unsupported combinations. The checkout request contains no Stripe code string.

Sellbase freezes gross line prices, stable line identities, quantities, tax settings and delivery alternatives when the Session is created. A signed completion is checked against the complete server-retrieved line allocation and the frozen store/checkout bindings. Exact discount cents are retained; inclusive tax is recomputed on the discounted gross amounts. Delivery and discounts update in one database transaction before order placement. Completed discount/address/delivery snapshots cannot be rewritten by a later event. A full discount with free delivery can create a zero-cost paid order, with a zero payment and no positive refundable balance.

Provider coupon, promotion-code and discount identities are retained in checkout/order metadata. They are not inserted into Sellbase's local discount UUIDs or redemption counters. Existing local automatic, stacked, scoped and free-shipping rules are not migrated or synchronized. Stripe Checkout supports one coupon or promotion code; codes restricted to existing Stripe products are not mapped to Sellbase's inline Checkout products. There is no claim of parity with local product/collection rules.

Exclusive positive local tax is rejected for this mode before reservation/provider creation because the current adapter represents that tax as an additional line. This feature does not enable Stripe Tax, invoices, paid custom domains or a new Stripe API version. Existing checkouts that omit `discount_mode` retain merchant behavior.

### Acceptance before rollout

Run the combined native unit, typecheck, build, lint and isolated database gates. Hosted Stripe TEST acceptance must then prove: eligible percent and fixed codes; no code; ineligible code rejection by Stripe; paid and free delivery; 100% discount with a zero total; exact line/order/payment/tax/refund amounts; immutable duplicate/reordered delivery; and unchanged legacy/deposit flow. Keep native/mock proof separate from actual hosted-provider evidence. This guide is not a claim that those hosted checks have passed.

## Español

Esta opción permite que el comprador introduzca un código de promoción válido en Stripe Checkout. Stripe controla la elegibilidad, los límites de uso y el cálculo del descuento de la cuenta conectada. Sellbase conserva el pedido, las cantidades originales, la entrega, los impuestos locales y el registro de reembolsos. Revisa los códigos activos de esa cuenta antes de activarla, especialmente si varias tiendas comparten la misma cuenta.

Configura `settings.checkout.stripe_hosted_discounts: { "currency": "USD" }` en el endpoint autenticado de ajustes, usando la moneda predeterminada real de la tienda. Si falta la opción o vale `null`, se conserva el comportamiento local. Es independiente de `stripe_hosted_shipping`: puede combinarse con entrega en Stripe, una tarifa local ya seleccionada o un pedido sin envío.

La tienda y el carrito deben anunciar `discount_mode: "stripe_hosted"`. El carrito necesita entre 1 y 100 líneas, la misma moneda en configuración/tienda/carrito, ningún código local introducido ni descuento local aplicado, e impuestos incluidos en el precio o tasa cero. Una regla local de envío gratuito cuenta aunque descuente cero. Solo se permite pago completo; los anticipos y combinaciones no compatibles conservan el flujo local. El formulario muestra importes preliminares, permite quitar códigos locales existentes y dirige la entrada del código a Stripe.

Sellbase guarda precios brutos, identidades de línea, cantidades, impuestos y opciones de entrega al crear la sesión. Después verifica el evento firmado y todas las líneas recuperadas del proveedor contra ese contexto. Conserva cada centavo de descuento y recalcula el impuesto incluido sobre los importes ya descontados. La entrega y los descuentos se concilian en una sola transacción antes de crear el pedido. Eventos posteriores no pueden cambiar los descuentos, la dirección ni la entrega de un pedido pagado. Un descuento del 100 % con entrega gratuita produce un pedido pagado de importe cero.

Las identidades del cupón y código de Stripe quedan en los metadatos, sin alterar los UUID ni contadores de descuentos locales. No se migran ni sincronizan reglas locales automáticas, acumuladas, por producto/colección o de envío gratuito. Stripe Checkout acepta un solo cupón o código; las restricciones a productos existentes de Stripe no se vinculan a los productos creados en línea por Sellbase. No se promete equivalencia con esas reglas locales.

El modo rechaza impuestos locales positivos añadidos al precio antes de reservar inventario o crear una sesión. No activa Stripe Tax, facturas, dominios de pago ni cambia la versión de API. Antes de habilitarlo, ejecuta las validaciones nativas y pruebas aisladas, y después demuestra los casos reales de Stripe TEST: códigos porcentuales y fijos, sin código, código no aplicable, entrega pagada/gratuita, descuento total, duplicados y exactitud de pedido/pago/impuestos/reembolso. Las pruebas con adaptadores simulados no demuestran aceptación del proveedor alojado.

## Provider references

- [Checkout discounts](https://docs.stripe.com/payments/checkout/discounts)
- [Create a Checkout Session](https://docs.stripe.com/api/checkout/sessions/create?api-version=2024-06-20)
- [Session and expanded line-item fields, API 2024-06-20](https://docs.stripe.com/api/checkout/sessions/object?api-version=2024-06-20)
- [Retrieve all Checkout line items](https://docs.stripe.com/api/checkout/sessions/line_items?api-version=2024-06-20)
