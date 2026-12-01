# 0028 — Return authoritative totals with shipping quotes

Status: accepted. Public implementation verified on 2026-12-01 against baseline
`5a77df557253b6bfd19232cf7e8e60d2f4d03c27`. Storefront integration and hosted
acceptance remain separate downstream gates.

Cart totals intentionally omit shipping. The public shipping-rate contract
previously supplied only the provider's rate amount, while checkout recomputed
the order from current lines, discounts and tax settings. Adding those two
numbers in a client is insufficient: shipping may be taxable, a free-shipping
discount may apply, and exclusive tax changes the total due. A client also
cannot recover a tax rate or its shipping applicability from rounded cart tax.

Each cart shipping quote gains optional totals with currency, subtotal,
discount, shipping, tax mode, tax amount and total amount. The handler loads
current cart pricing inputs once, computes the provider quote basis as before,
and runs the existing integer `calculateTotals` calculation for each option.
Existing cart rendering uses the same shared input loader. No tax policy or
money arithmetic is copied into the browser.

These totals describe full payment. They omit the cart contract's optional
deposit calculation because deposit settlement is a distinct existing checkout
operation. The response field is optional for rolling compatibility; the new
handler always supplies it for every returned rate. Digital-only carts still
return no shipping options.

In-flight shipping queries are cancelled before a successful cart operation
updates the React cart cache, and shipping quote caches are then invalidated.
This also replaces a first quote that has no completed cached response yet.
An active quote therefore refreshes when quantities, items or discount codes
change. Address changes already select a different
shipping query key. A consuming UI should avoid showing an earlier quote while
a refresh is pending and should treat absent quote totals honestly, without
estimating tax from rounded amounts.

The quote route only reads commerce data and calls the existing shipping quote
adapter. It does not reserve inventory, create a payment/checkout session or
send notifications. Prices/settings/discounts can change afterward; checkout
continues to recompute and validate current inputs before the provider handoff.
No migration, permission, provider credential or financial configuration changes
are part of this correction.

References: SPEC §8; `docs/decisions/0002-pricing.md`; `calculateTotals` in
`packages/core/src/pricing.ts`; `checkoutStart` in the storefront handler.
