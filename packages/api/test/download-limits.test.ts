import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApiApp, runJobs } from '../src/index.js';
import { createTestStore, sendWebhook, sql } from './helpers.js';

async function downloadFixture(downloadLimit: number | null = 1) {
  const store = await createTestStore();
  const agent = await store.token();
  const email = `download-${crypto.randomUUID()}@test.dev`;
  const product = await store.request('POST', '/products', {
    token: agent,
    body: {
      type: 'digital',
      title: 'Download limit fixture',
      status: 'active',
      variants: [{ price_amount: 100 }],
    },
  });
  expect(product.status, JSON.stringify(product.body)).toBe(200);
  const variantId = product.body.variants[0].id as string;
  const uploaded = await store.request('POST', `/variants/${variantId}/digital-assets`, {
    token: agent,
    body: {
      file_name: 'fixture.txt',
      content_base64: 'Zml4dHVyZQ==',
      download_limit: downloadLimit,
    },
  });
  expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(200);
  const cart = await store.request('POST', '/storefront/carts', { body: {} });
  expect(cart.status, JSON.stringify(cart.body)).toBe(200);
  const item = await store.request('POST', `/storefront/carts/${cart.body.token}/items`, {
    body: { variant_id: variantId, quantity: 1 },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(200);
  const checkout = await store.request('POST', '/storefront/checkout', {
    body: {
      cart_token: cart.body.token,
      email,
      success_url: 'https://shop.test/thanks',
      cancel_url: 'https://shop.test/cart',
    },
  });
  expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
  const eventId = `evt_${crypto.randomUUID()}`;
  const paid = await sendWebhook(store, {
    id: eventId,
    data: {
      type: 'checkout.paid',
      provider_event_id: eventId,
      checkout_session_id: checkout.body.checkout_session_id,
      provider_payment_id: `pi_${crypto.randomUUID()}`,
      method: 'card',
      amount: 100,
      currency: 'MXN',
      raw: {},
    },
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(200);
  expect(paid.body.outcome).toBe('order_placed');
  expect((await runJobs(store.deps, { storeId: store.storeId })).failed).toBe(0);
  const mail = store.emails.find((message) => message.to === email);
  const token = /storefront\/downloads\/([A-Za-z0-9_-]+)/.exec(mail?.text ?? '')?.[1] ?? '';
  expect(token).not.toBe('');
  const grants = await sql<{ id: string; storage_path: string }[]>`
    select g.id, a.storage_path
      from sellbase.digital_grants g join sellbase.digital_assets a on a.id = g.digital_asset_id
     where g.store_id = ${store.storeId}`;
  expect(grants).toHaveLength(1);
  const grant = grants[0];
  if (!grant) throw new Error('Expected one digital grant');
  const snapshot = async () =>
    (
      await sql<
        {
          downloads_used: number;
          download_limit: number | null;
          expires_at: Date;
          updated_at: Date;
        }[]
      >`
        select downloads_used, download_limit, expires_at, updated_at
          from sellbase.digital_grants where id = ${grant.id}`
    )[0];
  const info = () => store.request('GET', `/storefront/downloads/${token}/info`);
  expect((await info()).body).toMatchObject({
    status: 'ready',
    downloads_used: 0,
    download_limit: downloadLimit,
  });
  return { store, grantId: grant.id, storagePath: grant.storage_path, token, snapshot, info };
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Pause only the real consumption UPDATE, after each request's eligibility read. */
function consumptionGate(expectedRequests: number) {
  const entered = Array.from({ length: expectedRequests }, deferred);
  const proceed = deferred();
  let arrivals = 0;
  const gatedSql = new Proxy(sql, {
    apply(target, thisArg, args: unknown[]) {
      const chunks = args[0];
      const statement = Array.isArray(chunks) ? chunks.join(' ') : '';
      if (
        !/\bupdate\s+sellbase\.digital_grants\s+set\s+downloads_used\s*=\s*downloads_used\s*\+\s*1\b/i.test(
          statement,
        )
      ) {
        return Reflect.apply(target, thisArg, args) as unknown;
      }
      const ready = entered[arrivals++];
      if (!ready) throw new Error('Unexpected download consumption attempt');
      return (async () => {
        ready.release();
        await proceed.promise;
        // The driver executes the actual SQL. No query result is fabricated.
        return Reflect.apply(target, thisArg, args) as Promise<unknown>;
      })();
    },
  });
  const wait = async (requests: Promise<Response>[]) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(entered.map((gate) => gate.promise)),
        ...requests.map((request) =>
          request.then((response) => {
            throw new Error(`Download returned ${response.status} before every consumption gate`);
          }),
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Download consumption gate timed out')), 5000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return { sql: gatedSql, wait, release: proceed.release };
}

function download(api: ReturnType<typeof createApiApp>, token: string) {
  return Promise.resolve(
    api.request(`/sellbase-api/v1/storefront/downloads/${token}`, { redirect: 'manual' }),
  );
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sql.end();
});

describe('digital download allowance', () => {
  it('allows exactly one of two concurrent requests for the final download', async () => {
    const fixture = await downloadFixture();
    const signer = vi.spyOn(fixture.store.deps.storage, 'signedUrl');
    const gate = consumptionGate(2);
    const api = createApiApp(
      { ...fixture.store.deps, sql: gate.sql },
      { validateResponses: true, rateLimitPerMinute: 10_000 },
    );
    const requests = [download(api, fixture.token), download(api, fixture.token)];
    try {
      await gate.wait(requests);
      // Both requests passed their real SELECT while the allowance was available.
      expect(await fixture.snapshot()).toMatchObject({ downloads_used: 0, download_limit: 1 });
      gate.release();
      const responses = await Promise.all(requests);
      expect.soft(responses.map((response) => response.status).sort()).toEqual([302, 403]);
      expect.soft(await fixture.snapshot()).toMatchObject({
        downloads_used: 1,
        download_limit: 1,
      });
      expect.soft(signer).toHaveBeenCalledTimes(1);
      expect(signer).toHaveBeenCalledWith('sellbase-digital', fixture.storagePath, 300);
      const redirect = responses.find((response) => response.status === 302);
      expect(redirect?.headers.get('location')).toBe(
        `https://storage.test/sellbase-digital/${fixture.storagePath}?ttl=300`,
      );
      const denied = responses.find((response) => response.status === 403);
      expect(denied).toBeDefined();
      if (!denied) throw new Error('Expected the losing download to be rejected');
      expect(denied.headers.get('location')).toBeNull();
      expect(await denied.json()).toMatchObject({
        error: {
          code: 'FORBIDDEN',
          message: 'This download link reached its download limit.',
          hint: 'Contact the store to get a new download link.',
        },
      });
      expect((await fixture.info()).body).toMatchObject({
        status: 'limit_reached',
        downloads_used: 1,
      });
      expect((await download(api, fixture.token)).status).toBe(403);
      expect(signer).toHaveBeenCalledTimes(1);
      expect(await fixture.snapshot()).toMatchObject({ downloads_used: 1 });
    } finally {
      gate.release();
      await Promise.allSettled(requests);
    }
  });

  it('counts both concurrent requests when the grant is unlimited', async () => {
    const fixture = await downloadFixture(null);
    const signer = vi.spyOn(fixture.store.deps.storage, 'signedUrl');
    const gate = consumptionGate(2);
    const api = createApiApp(
      { ...fixture.store.deps, sql: gate.sql },
      { validateResponses: true, rateLimitPerMinute: 10_000 },
    );
    const requests = [download(api, fixture.token), download(api, fixture.token)];
    try {
      await gate.wait(requests);
      expect(await fixture.snapshot()).toMatchObject({ downloads_used: 0, download_limit: null });
      gate.release();
      const responses = await Promise.all(requests);
      expect(responses.map((response) => response.status)).toEqual([302, 302]);
      expect(signer).toHaveBeenCalledTimes(2);
      expect((await fixture.info()).body).toMatchObject({
        status: 'ready',
        downloads_used: 2,
        download_limit: null,
      });
      expect(await fixture.snapshot()).toMatchObject({ downloads_used: 2 });
    } finally {
      gate.release();
      await Promise.allSettled(requests);
    }
  });

  it.each(['missing', 'foreign_store', 'expired', 'exhausted', 'expired_and_exhausted'] as const)(
    'rejects a %s grant without consuming or signing',
    async (state) => {
      const fixture = await downloadFixture();
      if (state === 'expired' || state === 'expired_and_exhausted') {
        await sql`
          update sellbase.digital_grants set expires_at = now() - interval '1 hour'
           where id = ${fixture.grantId}`;
      }
      if (state === 'exhausted' || state === 'expired_and_exhausted') {
        await sql`update sellbase.digital_grants set downloads_used = 1 where id = ${fixture.grantId}`;
      }
      const before = await fixture.snapshot();
      const store = state === 'foreign_store' ? await createTestStore() : fixture.store;
      const signer = vi.spyOn(store.deps.storage, 'signedUrl');
      const token = state === 'missing' ? 'missing_'.repeat(6) : fixture.token;
      const response = await download(store.api, token);
      const missing = state === 'missing' || state === 'foreign_store';
      expect(response.status).toBe(missing ? 404 : 403);
      expect(response.headers.get('location')).toBeNull();
      expect(await response.json()).toMatchObject({
        error: {
          code: missing ? 'NOT_FOUND' : 'FORBIDDEN',
          message: missing
            ? 'This download link is not valid.'
            : state === 'exhausted'
              ? 'This download link reached its download limit.'
              : 'This download link has expired.',
          hint: 'Contact the store to get a new download link.',
        },
      });
      expect(signer).not.toHaveBeenCalled();
      expect(await fixture.snapshot()).toEqual(before);
    },
  );

  it.each(['expired', 'deleted'] as const)(
    'rejects a grant %s after the initial read and before consumption',
    async (state) => {
      const fixture = await downloadFixture();
      const signer = vi.spyOn(fixture.store.deps.storage, 'signedUrl');
      const gate = consumptionGate(1);
      const api = createApiApp(
        { ...fixture.store.deps, sql: gate.sql },
        { validateResponses: true, rateLimitPerMinute: 10_000 },
      );
      const request = download(api, fixture.token);
      try {
        await gate.wait([request]);
        expect(await fixture.snapshot()).toMatchObject({ downloads_used: 0 });
        if (state === 'expired') {
          await sql`
            update sellbase.digital_grants set expires_at = now() - interval '1 hour'
             where id = ${fixture.grantId}`;
        } else {
          await sql`delete from sellbase.digital_grants where id = ${fixture.grantId}`;
        }
        const before = await fixture.snapshot();
        gate.release();
        const response = await request;
        expect.soft(response.status).toBe(state === 'expired' ? 403 : 404);
        expect.soft(response.headers.get('location')).toBeNull();
        expect.soft(signer).not.toHaveBeenCalled();
        expect.soft(await fixture.snapshot()).toEqual(before);
        expect(await response.json()).toMatchObject({
          error: {
            code: state === 'expired' ? 'FORBIDDEN' : 'NOT_FOUND',
            message:
              state === 'expired'
                ? 'This download link has expired.'
                : 'This download link is not valid.',
          },
        });
      } finally {
        gate.release();
        await Promise.allSettled([request]);
      }
    },
  );

  it('keeps a claimed allowance consumed when Storage signing fails', async () => {
    const fixture = await downloadFixture();
    const signer = vi
      .spyOn(fixture.store.deps.storage, 'signedUrl')
      .mockRejectedValueOnce(new Error('Fixture Storage signing failure'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await download(fixture.store.api, fixture.token);
    expect(response.status).toBe(500);
    expect(response.headers.get('location')).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    expect(signer).toHaveBeenCalledTimes(1);
    expect(await fixture.snapshot()).toMatchObject({ downloads_used: 1, download_limit: 1 });
    expect((await fixture.info()).body).toMatchObject({
      status: 'limit_reached',
      downloads_used: 1,
    });
    expect((await download(fixture.store.api, fixture.token)).status).toBe(403);
    expect(signer).toHaveBeenCalledTimes(1);
    expect(await fixture.snapshot()).toMatchObject({ downloads_used: 1 });
  });
});
