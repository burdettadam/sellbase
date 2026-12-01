# Stripe readiness verification — 2026-12-01

## Result and evidence boundary

The Stripe SDK, hosted shipping and refund reconciliation changes passed native
verification. Hosted Stripe TEST acceptance is still outstanding. This report
does not authorize production checkout or establish live-payment readiness.

The database-tested source is
[`81bd430e02d623caae0ea376ba592608d924ba40`](https://github.com/burdettadam/sellbase/commit/81bd430e02d623caae0ea376ba592608d924ba40).
This report is based on
[`0e2d94bc1815d2b8a851496c82e00f647dcf699e`](https://github.com/burdettadam/sellbase/commit/0e2d94bc1815d2b8a851496c82e00f647dcf699e),
which includes the subsequent documentation regeneration. Earlier unit results
below cover unchanged unit-test paths; they are not a claim that every suite
was rerun against the final documentation commit.

## Verified native checks

Runtime: native Windows, Node **24.22.3**, pnpm **10.34.5**.

| Check                       | Result                       | Scope                                                                               |
| --------------------------- | ---------------------------- | ----------------------------------------------------------------------------------- |
| Frozen offline installation | PASS                         | Locked dependency graph                                                             |
| Core unit tests             | PASS — 165                   | Unit paths unchanged by the later API-only refund fix                               |
| Adapter unit tests          | PASS — 205                   | Same evidence boundary as core                                                      |
| Web unit tests              | PASS — 15                    | Same evidence boundary as core; **385 unit tests total**                            |
| API database integration    | PASS — 381 tests in 35 files | Includes **17 hosted-shipping** and **19 refund-reconciliation** tests at `81bd430` |
| Affected typechecks         | PASS — 4                     | Core, adapters, web and API                                                         |
| Full build                  | PASS — 9/9                   | Includes MCP build                                                                  |
| Lint                        | PASS                         | Zero warnings                                                                       |
| Examples check              | PASS                         | Generated/example integration contracts                                             |
| Documentation check         | PASS                         | 112 sections and 16 components after regeneration in `0e2d94b`                      |

The first build attempt lacked `chmod` on the transient process PATH. Adding
the already-installed Git `usr/bin` directory for that process resolved it;
the subsequent full build passed. Documentation initially reported stale
generated references; regeneration and the subsequent check passed.

### Database run and isolation

The integration run lasted **2026-12-01T21:51:06.024Z–21:52:11.599Z**
(**2:51:06–2:52:11 PM MST**). It used real native PostgreSQL **17.6.1.171**
with Sellbase migrations **0000–0016**. Auth, Storage, Vault, cron and net were
service facades, and the payment boundary used fake providers. These results
prove database/application behavior; they do not prove hosted Supabase services,
actual Stripe delivery or customer email receipt.

Cleanup passed: the child database process stopped and its disposable data was
removed. Protected databases on ports **54322** (schema **0012**) and **55422**
(schema **0016**) remained unchanged.

Native verification receipt SHA-256:

```text
4e97dec14ffbb41d7c073e2cc07855d8da10908529107893abcb522026ace724
```

## Responsibility boundary

| Stripe responsibility                                                           | Sellbase responsibility                                                                                         |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Official SDK transport and provider payment/refund objects                      | Durable request identities, authorization, audit and order/payment binding                                      |
| Hosted address collection and selection among configured fixed shipping options | Allowed-country/currency configuration, immutable checkout expectations and verified final-total reconciliation |
| Financial refund state, including Dashboard-initiated refunds                   | Signed-event validation, current-state retrieval, concurrency control and exactly-once local financial effects  |
| Payment receipt capabilities                                                    | Distinct order, fulfillment, download, booking and operational notifications                                    |

Initial hosted shipping is opt-in, restricted to **U.S. destinations**, fixed
options bound to the checkout currency, and **full-payment** checkouts. The
manual shipping workflow remains the fallback. Inventory holds, capacity,
cancellation, restocking, product data and fulfillment remain in Sellbase.
Tax and discount authority have not moved to Stripe.

**No existing customer email was removed.** Stripe receipt behavior and content
must be verified before suppressing any redundant payment-only notification.
No paid Stripe capability, paid CI, schema deployment, production activation or
main-branch merge was performed for this milestone.

## Release and acceptance gates

1. **Qualify the new artifacts.** Build/package the integrated source and
   qualify the generated app and Edge artifacts before updating the QA pin.
2. **Run hosted Stripe TEST shipping.** Complete both paid and zero-cost shipping
   choices; verify the persisted address, chosen rate, currency and exact totals.
   Exercise unsupported-input/manual fallback, duplicate delivery and expiry.
3. **Run hosted refund acceptance.** Reconcile Dashboard partial/full refunds,
   pending/failure changes and replay; confirm one local effect, no duplicate
   refund request, and preserved inventory/fulfillment.
4. **Verify receipts and replay recovery.** Inspect actual Stripe receipt content
   using supported TEST behavior; verify application notifications remain
   complete, and exercise webhook-before-response and lost-response recovery.
5. Record artifact/source identifiers and hosted evidence in the readiness
   tracker. Keep production checkout and made-to-order closed until their
   separate acceptance criteria pass.

Until these gates pass, describe the milestone as **implemented and natively
verified, with hosted acceptance pending**.
