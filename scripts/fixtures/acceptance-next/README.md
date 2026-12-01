# Locked Next acceptance fixture

The acceptance app is a standalone consumer. Its initial installation uses this lockfile with `--frozen-lockfile`, so it uses the same resolved dependency graph across runs and can be qualified offline.

The initial seed comes from the root `pnpm-lock.yaml` at commit `e7007be62287b8ee38e17f3bb589515263af431f` (SHA-256 `a40511c9301ef0ce296225b44d8580f3e0f4b0e11637c860af9ec243319b7214`).

- `next`, `react`, `react-dom`, and `@types/react` come from the `apps/playground` importer.
- `typescript` and `@types/node` come from the root importer.
- Only those six entries form the fixture importer. No workspace links are included.
- The seed retains the root `packages` and `snapshots` sections intact, including peer-qualified Next resolutions.

`scripts/lib/acceptance-next-fixture.mjs` adds the current run's local Sellbase tarball overrides to both the generated manifest and lock. Absolute local paths are generated at runtime and are not committed here. Later CLI package installation deliberately updates the generated app's manifest and lock.

When updating dependencies, refresh this manifest and lock together from a reviewed graph. Verify the generated app outside the repository workspace with a frozen install, then verify the CLI's six local tarball additions. Do not resolve new versions merely to accommodate stale offline registry metadata.
