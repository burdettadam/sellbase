import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const fixture = new URL('../fixtures/acceptance-next/', import.meta.url);

/** Materialize the locked standalone consumer with this run's local packages. */
export async function writeAcceptanceNextFixture(app, overrides) {
  if (
    overrides === null ||
    typeof overrides !== 'object' ||
    Array.isArray(overrides) ||
    Object.values(overrides).some((value) => typeof value !== 'string')
  ) {
    throw new Error('Acceptance overrides must be a string mapping.');
  }
  const [manifestText, rawLockText] = await Promise.all([
    readFile(new URL('package.json', fixture), 'utf8'),
    readFile(new URL('pnpm-lock.yaml', fixture), 'utf8'),
  ]);
  const lockText = rawLockText.replace(/\r\n/g, '\n');
  const manifest = JSON.parse(manifestText);
  if (
    manifest.pnpm !== undefined ||
    /^overrides:/m.test(lockText) ||
    (lockText.match(/^importers:$/gm) ?? []).length !== 1
  ) {
    throw new Error('Unexpected acceptance fixture configuration.');
  }
  // JSON flow mappings are valid YAML and quote Windows paths correctly.
  const lock = lockText.replace(
    /^importers:$/m,
    `overrides: ${JSON.stringify(overrides)}\n\nimporters:`,
  );
  await writeFile(
    join(app, 'package.json'),
    JSON.stringify({ ...manifest, pnpm: { overrides } }, null, 2) + '\n',
    { flag: 'wx' },
  );
  await writeFile(join(app, 'pnpm-lock.yaml'), lock, { flag: 'wx' });
}
