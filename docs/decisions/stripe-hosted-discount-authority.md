# Opt-in Stripe account discount authority

Status: implementation decision for the combined readiness branch; hosted acceptance remains a release gate.

## Decision

Keep legacy merchant pricing as the default. An explicit store setting and checkout request delegate eligible promotion-code collection and redemption to the connected Stripe account. The operator authorizes eligible codes from that account, rather than a synchronized copy of Sellbase rules. Only full payments with matching currencies, no applied/entered local discounts and inclusive or zero tax qualify.

Freeze gross line identities, original quantities, tax configuration and delivery alternatives in existing checkout JSON snapshots. Retrieve and verify all actual provider allocations after a signed completion. Reconcile shipping and discount cents under one checkout row lock before order placement. Recompute the frozen local tax basis after the actual discount, retain provider identities in metadata, and reject changes to a completed financial snapshot. Existing SQL migration files and local discount/redemption tables remain unchanged.

This supports zero-cost paid orders through the existing Session-ID payment fallback. It does not enable Stripe Tax or represent positive exclusive tax as coupon-eligible merchandise. Local stacked, automatic, product/collection and free-shipping rules retain their own path; no parity or code synchronization is claimed. Inline Stripe products do not reuse preexisting Stripe product restrictions.

## Activation prerequisites

The release remains on Stripe API `2024-06-20`. Verify **Adaptive Pricing off in the actual connected environment before creating a Session**. Inline products are eligible for localization, but the reconciler deliberately rejects non-null `currency_conversion` and requires the frozen currency and amounts. The API capability flags cannot establish the Dashboard setting. A paid event that fails this check is an unsupported paid checkout, so checking only after payment is insufficient.

The per-Session `adaptive_pricing` override was introduced in `2024-11-20.acacia`; adding it to the pinned request or changing capture semantics is outside this decision. Dashboard changes do not reverse already converted Sessions. The operator must verify the setting first and use fresh TEST Sessions. In the legacy test-mode sandbox, a setting may also affect live mode unless its page clearly establishes TEST isolation.

Receipt ownership does not make TEST email an automatic-delivery proof. Stripe documents automatic receipt email for live payments; use recorded parameters, hosted receipt inspection and an explicitly authorized manual TEST receipt for QA. Existing `payment_intent_data.receipt_email` overrides **Successful payments off** for live payment receipts. Automatic refund email has a separate setting. Preserve Sellbase's order/fulfillment notifications, and treat live receipt settings and delivery as a separate launch gate under [ADR 0029](0029-stripe-receipt-ownership.md).

## Why

Turning on a code field alone would let Stripe change the collected amount while Sellbase kept its original total. Reapplying a local discount after payment could produce different rounding or eligibility. Provider allocation proof and immutable local context preserve the exact cents collected and the quantities needed for fulfillment and refunds.

Removing the opt-in stops new provider-discount sessions; existing sessions keep their frozen authority and reconciliation context. Store/tax/catalog edits after creation cannot reprice them. This makes rollout reversible without changing published migrations.

## Decisión en español

El flujo local sigue siendo el predeterminado. La activación explícita delega los códigos elegibles a la cuenta conectada de Stripe, sin sincronizar reglas locales. Sellbase fija precios, líneas, cantidades, impuestos y entrega; verifica el evento firmado y la asignación completa del proveedor; y concilia entrega y descuento en una sola transacción antes de crear el pedido. Los datos financieros completados son inmutables. Desactivar la opción afecta nuevas sesiones; las existentes conservan su contexto. No se activa Stripe Tax ni se promete equivalencia con descuentos locales acumulados o por producto/colección.

Antes de crear sesiones, verifica que Adaptive Pricing esté desactivado en el entorno conectado: la API fijada en `2024-06-20` no ofrece el control por sesión introducido en `2024-11-20.acacia`, y la conciliación rechaza conversiones de moneda. Los indicadores de capacidad no verifican ese ajuste. Los cambios de ajustes en TEST heredado pueden afectar al modo real. Los recibos TEST manuales no demuestran entrega automática real; `receipt_email` sí anula el interruptor de pagos exitosos en modo real. Conserva los mensajes de pedido/entrega de Sellbase y la condición separada de lanzamiento para recibos reales.

## Primary references

- [Adaptive Pricing, inline prices and environment settings](https://docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing?payment-ui=stripe-hosted)
- [2024-06-20 currency conversion fields](https://docs.stripe.com/api/checkout/sessions/object.md?query=currency_conversion&api-version=2024-06-20)
- [2024-11-20 per-Session override](https://docs.stripe.com/changelog/acacia/2024-11-20/adaptive-pricing-param)
- [Legacy TEST versus isolated sandbox settings](https://docs.stripe.com/testing-use-cases#compare)
- [Receipt email and TEST behavior](https://docs.stripe.com/receipts)
- [Explicit receipt email, API 2024-06-20](https://docs.stripe.com/api/payment_intents/create.md?query=receipt_email&api-version=2024-06-20)
