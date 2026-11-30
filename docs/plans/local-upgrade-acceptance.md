# Local installer and upgrade acceptance

## Finding

At source baseline `7c137eb482cd8c6f82a6499f2a7e3c31a5eaf59e`, the
acceptance runner installs migrations through `0016`, then tries to simulate
`0009` by removing only `0010`. Later version rows remain, so the CLI still sees
`max(version) = '0016'` and finds no pending migration. The fixture also restores
checkout and jobs functions from before later migrations.

## Bounded correction

1. Keep the existing clean local installation and scripted MCP test purchase.
2. Require the source migration tip to be `0016_refund_request_identity.sql`,
   preceded by `0015`, before packaging or resetting any database. A newer tip
   must cause an early error until this explicit fixture is reviewed and updated.
3. Verify that the clean install has every source version in both
   `sellbase.schema_version` and `supabase_migrations.schema_migrations`, the two
   refund identity columns, their validated completeness constraint and index,
   and no refund rows.
4. Recreate the disposable local `0015` shape by dropping only the two `0016`
   columns and removing only `0016` from both histories in one transaction.
   PostgreSQL also drops the constraint and index that depend on those columns.
5. Run the real CLI dry run. Require `0016` to be pending and applicable, with
   both histories, the refund schema and both component fixtures unchanged after
   rollback. Run the real upgrade and require the exact clean-install state to
   return, together with the existing component update/edit-preservation checks.
6. Require matching nonempty schema and data dump files. Report local acceptance
   only after all assertions and the existing ten-minute limit have passed.

This changes the acceptance runner only. It does not change production migration
files, the CLI upgrade algorithm, schemas, backups or deployment behavior.

## Local setup and cost boundary

The complete runner needs Docker, psql, executable pnpm/Supabase CLI shims and a
dedicated disposable local Supabase stack with project ID `sellbase` and the
repository's default loopback ports (`54321` API, `54322` PostgreSQL). It uses the
repository-installed CLI; record its actual version and retain the lockfile.
The production deploy guide currently documents Supabase CLI `2.118.0` and
`config.toml`; a different native or experimental CLI is a separate environment.

The reset uses `--local`; SQL fixture changes use only the hard-coded loopback
database URL. Do not substitute a hosted connection, link an existing shop,
create a paid project, or reinterpret the fixture as a production rollback.
Migration `0016` explicitly retains its additive columns during a real rollback:
the fixture may remove them only because its fresh local database has no refunds.

Stripe test credentials remain required by the existing purchase step. The
runner rejects a non-test secret-key prefix. Supply secrets through the existing
private environment mechanism and keep their values out of logs and receipts.
No hosted Supabase project or paid infrastructure is required or authorized.

The runner destroys the local database. Its final restart restores repository
configuration and function bundles, not prior data. Use only a disposable stack.
If Docker, required executables or test credentials are unavailable, record the
full acceptance gate as unrun; a bare PostgreSQL test is not this installer gate.

## Migration-history limitation

Sellbase's upgrade preflight compares the four-digit source versions with
`max(sellbase.schema_version.version)`. Application then delegates to Supabase
migration commands, which reconcile the filename-derived versions against
`supabase_migrations.schema_migrations`.

A historically timestamp-named installation and today's sequential source files
can describe the same SQL with different migration identities. Supabase CLI
`--include-all` does not map those identities or reconcile missing local history.
This fixture requires exact sequential histories; it does not rename migrations,
repair history, or prove a timestamp-history upgrade. That path needs a separate
reviewed mapping and a faithful disposable rehearsal before touching a real shop.

## Qualification

The acceptance runner is itself the behavioral regression: its assertions cover
the latest migration's SQL effects, dry-run rollback, actual migration application,
both migration ledgers, component preservation and dump-file creation.

Before running it, check syntax, lint and formatting in the authorized workspace:

```bash
node --check scripts/acceptance.mjs
pnpm exec eslint scripts/acceptance.mjs --max-warnings=0
pnpm exec prettier --check scripts/acceptance.mjs docs/plans/local-upgrade-acceptance.md CHANGELOG.md
```

With the disposable local prerequisites available, run `pnpm acceptance` and
record the source commit, Node/pnpm/Supabase/PostgreSQL versions, command result,
migration assertions and elapsed time. A completed receipt must come from that
run. This plan records intended checks, not a passing execution.

A pass establishes local installation plus the synthetic `0015` to `0016`
sequential-history transition. The MCP purchase uses a direct Stripe test
PaymentIntent and the shared order/jobs path. It does not establish hosted
Checkout or webhook arrival, delivery through a configured email provider,
hosted owner invitations, hosted migration compatibility, or backup restore.
The two dump files cover the Sellbase schema/data path only; they are not a
whole-platform restore receipt for Auth, Storage objects, Vault or service config.

## Source qualification status

The updated runner passed Node syntax checking, workspace lint and formatting on Node 24.22.3 / pnpm 10.34.5. The full installer/upgrade command has not been run for this change. Existing retained local databases must not be reset to turn this source-only qualification into an installer claim; a separately identified disposable local stack is required.
