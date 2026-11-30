import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (request: Request) => Response | Promise<Response>;
type QueryRow = { id: string } | { secret: null };
const storeId = '10000000-0000-4000-8000-000000000001';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let query = vi.fn<() => Promise<QueryRow[]>>();
let createSql = vi.fn(() => query);
let serve = vi.fn<(handler: Handler) => void>();

async function request(signature: string | null) {
  const handler = serve.mock.calls[0]?.[0];
  if (!handler) throw new Error('The Edge webhooks function has not started serving.');
  return handler(
    new Request('https://api.test/sellbase-webhooks/stripe', {
      method: 'POST',
      headers: signature === null ? {} : { 'stripe-signature': signature },
      body: '{}',
    }),
  );
}

async function expectUnconfiguredProvider() {
  // A present header reaches the real store/secret lookups. The fixture has no
  // integration, so it stops before signature verification or provider I/O.
  const response = await request('present-fixture');
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Webhooks for "stripe" are not configured.',
    },
  });
}

beforeEach(() => {
  vi.resetModules();
  query = vi.fn<() => Promise<QueryRow[]>>().mockResolvedValue([{ secret: null }]);
  createSql = vi.fn(() => query);
  serve = vi.fn<(handler: Handler) => void>();
  vi.doMock('../src/db.js', () => ({ createSql }));
  const env = new Map([
    ['SUPABASE_URL', 'https://example.supabase.co'],
    ['SUPABASE_SERVICE_ROLE_KEY', 'test-service-role'],
    ['SUPABASE_DB_URL', 'postgresql://test.invalid/postgres'],
  ]);
  vi.stubGlobal('Deno', { env: { get: (name: string) => env.get(name) }, serve });
});

afterEach(() => {
  vi.doUnmock('../src/db.js');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('Edge webhooks startup', () => {
  it('settles the initial store lookup before serving and reuses its cache', async () => {
    const started = gate();
    const ready = gate();
    query.mockImplementationOnce(async () => {
      started.release();
      await ready.promise;
      return [{ id: storeId }];
    });
    const loading = import('../src/edge/webhooks.js');
    try {
      const first = await Promise.race([
        started.promise.then(() => 'lookup'),
        loading.then(() => 'served'),
      ]);
      expect(first).toBe('lookup');
      expect(serve).not.toHaveBeenCalled();
      ready.release();
      await loading;
      expect(serve).toHaveBeenCalledTimes(1);
      expect(createSql).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);

      // Module warmup has already run. The per-request signature guard adds no
      // store or secret lookup for an unsigned request.
      expect((await request(null)).status).toBe(401);
      expect(query).toHaveBeenCalledTimes(1);

      await expectUnconfiguredProvider();
      // The two secret reads use the same dependencies and cached store.
      expect(query).toHaveBeenCalledTimes(3);
      expect(createSql).toHaveBeenCalledTimes(1);
    } finally {
      ready.release();
      await loading;
    }
  });

  it('serves before a store exists and retries store resolution after installation', async () => {
    query.mockResolvedValueOnce([]);
    await import('../src/edge/webhooks.js');
    expect(query).toHaveBeenCalledTimes(1);
    expect(serve).toHaveBeenCalledTimes(1);

    expect((await request(null)).status).toBe(401);
    expect(query).toHaveBeenCalledTimes(1);

    query.mockResolvedValueOnce([{ id: storeId }]);
    await expectUnconfiguredProvider();
    // Failed startup lookup, successful retry, then the two secret reads.
    expect(query).toHaveBeenCalledTimes(4);
    expect(createSql).toHaveBeenCalledTimes(1);
  });

  it('does not log a startup connection error or prevent a later request retry', async () => {
    const logs = (['error', 'warn', 'info', 'log'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    query.mockRejectedValueOnce(
      new Error('postgresql://test:synthetic-secret@example.invalid/postgres'),
    );
    await import('../src/edge/webhooks.js');
    expect(query).toHaveBeenCalledTimes(1);
    expect(serve).toHaveBeenCalledTimes(1);
    for (const log of logs) expect(log).not.toHaveBeenCalled();

    expect((await request(null)).status).toBe(401);
    expect(query).toHaveBeenCalledTimes(1);

    query.mockResolvedValueOnce([{ id: storeId }]);
    await expectUnconfiguredProvider();
    expect(query).toHaveBeenCalledTimes(4);
    expect(createSql).toHaveBeenCalledTimes(1);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});
