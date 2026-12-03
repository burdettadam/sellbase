# Cart variant image qualification

## Change

Cart thumbnails previously used the first media record for a product, without
considering the selected variant. The pricing query now prefers an image attached
to that variant, then falls back to the first image for the same product and
store. Video records are excluded, and position, creation time and ID provide a
deterministic order.

The regression suite covers distinct variant thumbnails, product fallback,
quantity updates and cart reloads with the expected variant IDs and prices,
video-only variant fallback, and a product without images.

## Qualified source and results

Base: `eeaf2a1ff6a86b415e627281e1fb2c0fb4be72f1`.

The native real API/SQL baseline control produced **2 failed, 1 passed**. With the
query change, **all 3 tests passed** against a disposable database with the 18
current migrations. Cleanup completed, and the original source and test
inventory were restored. These tests created no checkout and invoked no payment
provider.

Focused ESLint and Prettier checks passed. The SDK and MCP builds passed. An
initial API TypeScript check exhausted its 512 MiB heap. A separate continuation
using TypeScript 6.0.3 with a 1 GiB heap then passed with exit code 0 and empty
stdout/stderr. All eight restoration and preservation checks passed; the 21
existing SDK/MCP build outputs remained unchanged.

## Source boundaries

The pricing file is byte-identical before and after formatting:
`1ae2a443551f5c6b756ceb9464690756de0e423f5d8977917953254ff26b2e32`.

The SQL-executed test file has SHA-256
`62bb9c900736fc4e9c47b0f569afecd54f7f739c5fc8a9413d40243b7be87657`.
The formatted test file has SHA-256
`e8024270174aa4bd9e34b77f781cff812df454a94703f19635df89f1f2626fea`.
The native operator and an independent source reviewer checked its three diff
hunks: only expression wrapping, split object fields and trailing commas changed.
Values, assertions and call order are unchanged. The formatted test passed static checks and has not been rerun against
SQL.

This qualifies the API image-selection change within the stated native test
boundary. Deployment, hosted cart UI confirmation and the remaining platform
acceptance checks are separate work.
