import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (request: Request) => Response | Promise<Response>;
type StoreRow = { id: string };
const storeId = '10000000-0000-4000-8000-000000000001';
const serviceKey = 'test-service-role';
const databaseUrl = 'postgresql://test.invalid/postgres';
const emptySummary = { processed: 0, failed: 0, webhooks: { sent: 0, failed: 0 } };
const logMethods = ['error', 'warn', 'info', 'log'] as const;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let query = vi.fn<(...args: unknown[]) => Promise<StoreRow[]>>();
let createSql = vi.fn(() => query);
let serve = vi.fn<(handler: Handler) => void>();
let externalFetch = vi.fn<typeof fetch>();

async function request(authorization: string | null = `Bearer ${serviceKey}`) {
  const handler = serve.mock.calls[0]?.[0];
  if (!handler) throw new Error('The Edge jobs handler has not started serving.');
  return handler(
    new Request('https://jobs.test/sellbase-jobs', {
      method: 'POST',
      headers: authorization === null ? {} : { authorization },
    }),
  );
}

function statements() {
  return query.mock.calls
    .map(([parts]) => (Array.isArray(parts) ? parts.join(' ') : String(parts)))
    .map((statement) => statement.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function expectSilentStartup() {
  for (const method of logMethods) expect(console[method]).not.toHaveBeenCalled();
  expect(externalFetch).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetModules();
  // Empty eligibility results keep the real worker on its no-provider-work path.
  query = vi.fn<(...args: unknown[]) => Promise<StoreRow[]>>().mockResolvedValue([]);
  createSql = vi.fn(() => query);
  serve = vi.fn<(handler: Handler) => void>();
  externalFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected external I/O.'));
  vi.doMock('../src/db.js', () => ({ createSql }));
  vi.stubGlobal('fetch', externalFetch);
  for (const method of logMethods) vi.spyOn(console, method).mockImplementation(() => {});
  const env = new Map([
    ['SUPABASE_URL', 'https://example.supabase.co'],
    ['SUPABASE_SERVICE_ROLE_KEY', serviceKey],
    ['SUPABASE_DB_URL', databaseUrl],
  ]);
  vi.stubGlobal('Deno', { env: { get: (name: string) => env.get(name) }, serve });
});

afterEach(() => {
  vi.doUnmock('../src/db.js');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('Edge jobs startup', () => {
  it('settles the read-only startup lookup before serving and reuses its SQL client', async () => {
    const started = gate();
    const ready = gate();
    query.mockImplementationOnce(async () => {
      started.release();
      await ready.promise;
      return [{ id: storeId }];
    });
    const loading = import('../src/edge/jobs.js');
    try {
      const first = await Promise.race([
        started.promise.then(() => 'lookup'),
        loading.then(() => 'served'),
      ]);
      expect(first).toBe('lookup');
      expect(serve).not.toHaveBeenCalled();
      expect(statements()).toEqual(['select sellbase.current_store_id() as id']);
      expectSilentStartup();

      ready.release();
      await loading;
      expect(serve).toHaveBeenCalledTimes(1);
      expect(createSql).toHaveBeenCalledExactlyOnceWith(databaseUrl, {
        max: 3,
        applicationName: 'sellbase-jobs',
      });
      expect((await request(null)).status).toBe(401);
      expect(query).toHaveBeenCalledTimes(1);
      expectSilentStartup();

      const response = await request();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(emptySummary);
      expect(statements()[1]).toBe('select sellbase.release_expired_checkouts()');
      expect(createSql).toHaveBeenCalledTimes(1);
      expect(externalFetch).not.toHaveBeenCalled();
    } finally {
      ready.release();
      await loading;
    }
  });

  it('keeps serving before a store exists and permits a later authorized empty run', async () => {
    await import('../src/edge/jobs.js');
    expect(query).toHaveBeenCalledTimes(1);
    expect(statements()).toEqual(['select sellbase.current_store_id() as id']);
    expect(serve).toHaveBeenCalledTimes(1);
    expectSilentStartup();

    expect((await request('Bearer wrong-key')).status).toBe(401);
    expect(query).toHaveBeenCalledTimes(1);
    expectSilentStartup();

    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(emptySummary);
    expect(statements()[1]).toBe('select sellbase.release_expired_checkouts()');
    expect(createSql).toHaveBeenCalledTimes(1);
    expect(externalFetch).not.toHaveBeenCalled();
  });

  it('keeps connection failures private and lets the real worker retry after startup', async () => {
    const sensitive = 'postgresql://test:synthetic-secret@example.invalid/postgres';
    query
      .mockRejectedValueOnce(new Error(sensitive))
      .mockRejectedValueOnce(Object.assign(new Error(sensitive), { code: 'ECONNRESET' }));
    await import('../src/edge/jobs.js');
    expect(query).toHaveBeenCalledTimes(1);
    expect(serve).toHaveBeenCalledTimes(1);
    expectSilentStartup();

    expect((await request(null)).status).toBe(401);
    expect(query).toHaveBeenCalledTimes(1);
    const failed = await request();
    expect(failed.status).toBe(503);
    const failure = await failed.json();
    expect(failure).toMatchObject({ error: { code: 'JOBS_FAILED' } });
    expect(statements()).toEqual([
      'select sellbase.current_store_id() as id',
      'select sellbase.release_expired_checkouts()',
    ]);

    const recovered = await request();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual(emptySummary);
    expect(createSql).toHaveBeenCalledTimes(1);
    expect(externalFetch).not.toHaveBeenCalled();
    const exposed = JSON.stringify([
      failure,
      ...logMethods.flatMap((method) => vi.mocked(console[method]).mock.calls),
    ]);
    expect(exposed).not.toContain(sensitive);
    expect(exposed).not.toContain('synthetic-secret');
  });
});
