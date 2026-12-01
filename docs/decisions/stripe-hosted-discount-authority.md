# Opt-in Stripe account discount authority

Status: implementation decision for the combined readiness branch; hosted acceptance remains a release gate.

## Decision

Keep legacy merchant pricing as the default. An explicit store setting and checkout request delegate eligible promotion-code collection and redemption to the connected Stripe account. The operator authorizes eligible codes from that account, rather than a synchronized copy of Sellbase rules. Only full payments with matching currencies, no applied/entered local discounts and inclusive or zero tax qualify.

Freeze gross line identities, original quantities, tax configuration and delivery alternatives in existing checkout JSON snapshots. Retrieve and verify all actual provider allocations after a signed completion. Reconcile shipping and discount cents under one checkout row lock before order placement. Recompute the frozen local tax basis after the actual discount, retain provider identities in metadata, and reject changes to a completed financial snapshot. Existing SQL migration files and local discount/redemption tables remain unchanged.

This supports zero-cost paid orders through the existing Session-ID payment fallback. It does not enable Stripe Tax or represent positive exclusive tax as coupon-eligible merchandise. Local stacked, automatic, product/collection and free-shipping rules retain their own path; no parity or code synchronization is claimed. Inline Stripe products do not reuse preexisting Stripe product restrictions.

## Why

Turning on a code field alone would let Stripe change the collected amount while Sellbase kept its original total. Reapplying a local discount after payment could produce different rounding or eligibility. Provider allocation proof and immutable local context preserve the exact cents collected and the quantities needed for fulfillment and refunds.

Removing the opt-in stops new provider-discount sessions; existing sessions keep their frozen authority and reconciliation context. Store/tax/catalog edits after creation cannot reprice them. This makes rollout reversible without changing published migrations.

## Decisión en español

El flujo local sigue siendo el predeterminado. La activación explícita delega los códigos elegibles a la cuenta conectada de Stripe, sin sincronizar reglas locales. Sellbase fija precios, líneas, cantidades, impuestos y entrega; verifica el evento firmado y la asignación completa del proveedor; y concilia entrega y descuento en una sola transacción antes de crear el pedido. Los datos financieros completados son inmutables. Desactivar la opción afecta nuevas sesiones; las existentes conservan su contexto. No se activa Stripe Tax ni se promete equivalencia con descuentos locales acumulados o por producto/colección.
