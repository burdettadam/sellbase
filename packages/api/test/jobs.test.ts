import { afterAll, describe, expect, it } from 'vitest';
import { createSql, runJobs } from '../src/index.js';
import { createTestStore, DB_URL, sql, type TestStore } from './helpers.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function notificationEvent(store: TestStore) {
  const [order] = await sql<{ id: string }[]>`
    insert into sellbase.orders (store_id, number, email, currency, subtotal_amount, total_amount)
    values (${store.storeId}, 1, 'buyer@test.dev', 'MXN', 1000, 1000) returning id`;
  const [event] = await sql<{ id: string }[]>`
    insert into sellbase.events (store_id, type, entity, entity_id, created_at)
    values (${store.storeId}, 'notification.requested', 'order', ${order!.id}, now() - interval '1 minute')
    returning id`;
  return event!.id;
}

async function eventState(id: string) {
  const [row] = await sql<{ attempts: number; last_error: string | null; processed: boolean }[]>`
    select attempts, last_error, processed_at is not null as processed
      from sellbase.events where id = ${id}`;
  return row;
}

afterAll(async () => {
  await sql.end();
});

describe('durable notification outbox', () => {
  it('commits the business event before a provider failure and retries the queued message', async () => {
    const store = await createTestStore();
    const eventId = await notificationEvent(store);
    const original = await store.deps.notify(store.storeId);
    const keys: string[] = [];
    let fail = true;
    store.deps.notify = async () => ({
      ...original,
      async send(message) {
        keys.push(message.idempotency_key);
        if (fail) {
          fail = false;
          throw new Error('provider temporarily unavailable');
        }
        return original.send(message);
      },
    });

    expect(await runJobs(store.deps, { storeId: store.storeId })).toMatchObject({
      processed: 1,
      failed: 1,
    });
    expect(await eventState(eventId)).toEqual({
      attempts: 1,
      last_error: null,
      processed: true,
    });
    const [queued] = await sql<{ id: string }[]>`
      select id from sellbase.notifications where event_id = ${eventId}`;
    expect(queued).toBeDefined();
    expect(await sql`select notification_id from sellbase.notification_outbox where notification_id = ${queued!.id}`).toHaveLength(1);

    await sql`update sellbase.notification_outbox set next_attempt_at = now() where notification_id = ${queued!.id}`;
    expect(await runJobs(store.deps, { storeId: store.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(keys).toEqual([`notification-${queued!.id}`, `notification-${queued!.id}`]);
    expect(store.emails).toHaveLength(1);
    expect(await sql`select notification_id from sellbase.notification_outbox where notification_id = ${queued!.id}`).toHaveLength(0);
    const [sent] = await sql<{ status: string; error: string | null }[]>`
      select status, error from sellbase.notifications where id = ${queued!.id}`;
    expect(sent).toEqual({ status: 'sent', error: null });
  });

  it('recovers after a provider accepted the email but the response was lost', async () => {
    const store = await createTestStore();
    const eventId = await notificationEvent(store);
    const provider = await store.deps.notify(store.storeId);
    const accepted = new Map<string, { provider_message_id: string }>();
    const keys: string[] = [];
    store.deps.notify = async () => ({
      ...provider,
      async send(message) {
        keys.push(message.idempotency_key);
        let result = accepted.get(message.idempotency_key);
        if (!result) {
          result = await provider.send(message);
          accepted.set(message.idempotency_key, result);
          throw new Error('provider accepted the message; acknowledgement was lost');
        }
        return result;
      },
    });

    expect(await runJobs(store.deps, { storeId: store.storeId })).toMatchObject({
      processed: 1,
      failed: 1,
    });
    const [queued] = await sql<{ id: string }[]>`
      select id from sellbase.notifications where event_id = ${eventId}`;
    await sql`update sellbase.notification_outbox set next_attempt_at = now() where notification_id = ${queued!.id}`;
    expect(await runJobs(store.deps, { storeId: store.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(keys).toEqual([`notification-${queued!.id}`, `notification-${queued!.id}`]);
    expect(store.emails).toHaveLength(1);
    expect(await eventState(eventId)).toMatchObject({ processed: true, attempts: 1 });
  });

  it('leases a delivery so concurrent workers cannot send it at the same time', async () => {
    const store = await createTestStore();
    await notificationEvent(store);
    const provider = await store.deps.notify(store.storeId);
    const entered = gate();
    const release = gate();
    let calls = 0;
    store.deps.notify = async () => ({
      ...provider,
      async send(message) {
        calls += 1;
        entered.release();
        await release.promise;
        return provider.send(message);
      },
    });

    const first = runJobs(store.deps, { storeId: store.storeId });
    try {
      await entered.promise;
      const second = await runJobs(store.deps, { storeId: store.storeId });
      expect(second).toEqual({ processed: 0, failed: 0, webhooks: { sent: 0, failed: 0 } });
      expect(calls).toBe(1);
    } finally {
      release.release();
      await first;
    }
    expect(await first).toMatchObject({ processed: 1, failed: 0 });
    expect(store.emails).toHaveLength(1);
  });

  it('resolves providers outside database transactions with a three-connection pool', async () => {
    const pool = createSql(DB_URL, { max: 3 });
    const ready = gate();
    let factories = 0;
    const stores = await Promise.all([createTestStore(), createTestStore(), createTestStore()]);
    await Promise.all(stores.map(notificationEvent));
    const workers = stores.map(async (store) => {
      const provider = await store.deps.notify(store.storeId);
      return runJobs(
        {
          ...store.deps,
          sql: pool,
          async notify(id) {
            factories += 1;
            if (factories === 3) ready.release();
            await ready.promise;
            await pool`select id from sellbase.stores where id = ${id}`;
            return provider;
          },
        },
        { storeId: store.storeId },
      );
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const results = await Promise.race([
        Promise.all(workers),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Notification dependency pool deadlock')), 2500);
        }),
      ]);
      expect(results).toEqual([
        { processed: 1, failed: 0, webhooks: { sent: 0, failed: 0 } },
        { processed: 1, failed: 0, webhooks: { sent: 0, failed: 0 } },
        { processed: 1, failed: 0, webhooks: { sent: 0, failed: 0 } },
      ]);
      expect(stores.map((store) => store.emails.length)).toEqual([1, 1, 1]);
    } finally {
      clearTimeout(timeout);
      ready.release();
      await pool.end({ timeout: 0 });
      await Promise.allSettled(workers);
    }
  });

  it('stops after eight provider failures and retains a visible failure record', async () => {
    const store = await createTestStore();
    const eventId = await notificationEvent(store);
    const provider = await store.deps.notify(store.storeId);
    let calls = 0;
    store.deps.notify = async () => ({
      ...provider,
      async send() {
        calls += 1;
        throw new Error('provider unavailable');
      },
    });

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      if (attempt > 1)
        await sql`update sellbase.notification_outbox set next_attempt_at = now() where store_id = ${store.storeId}`;
      expect(await runJobs(store.deps, { storeId: store.storeId })).toMatchObject({
        processed: attempt === 1 ? 1 : 0,
        failed: 1,
      });
    }
    expect(await runJobs(store.deps, { storeId: store.storeId })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(calls).toBe(8);
    expect(await eventState(eventId)).toMatchObject({ attempts: 1, processed: true });
    const [failed] = await sql<{ status: string; error: string }[]>`
      select status, error from sellbase.notifications where event_id = ${eventId}`;
    expect(failed).toEqual({ status: 'failed', error: 'provider unavailable' });
    expect(await sql`select notification_id from sellbase.notification_outbox`).toHaveLength(0);
  });
  it('marks an abandoned final-attempt lease failed after a worker crash', async () => {
    const store = await createTestStore();
    const [notification] = await sql<{ id: string }[]>\`
      insert into sellbase.notifications (store_id, channel, "to", template)
      values (${store.storeId}, 'email', 'buyer@test.dev', 'order_confirmation')
      returning id\`;
    await sql\`
      insert into sellbase.notification_outbox
        (notification_id, store_id, payload, attempts, next_attempt_at, locked_at)
      values (
        ${notification!.id},
        ${store.storeId},
        ${sql.json({
          to: 'buyer@test.dev',
          subject: 'Order confirmation',
          html: '<p>Order received</p>',
          text: 'Order received',
          idempotency_key: `notification-${notification!.id}`,
        })},
        8,
        now() - interval '6 minutes',
        now() - interval '6 minutes'
      )\`;

    expect(await runJobs(store.deps, { storeId: store.storeId })).toMatchObject({
      processed: 0,
      failed: 1,
    });
    const [failed] = await sql<{ status: string; error: string | null }[]>\`
      select status, error from sellbase.notifications where id = ${notification!.id}\`;
    expect(failed).toEqual({
      status: 'failed',
      error: 'Delivery worker stopped after the final attempt.',
    });
    expect(await sql\`select notification_id from sellbase.notification_outbox where notification_id = ${notification!.id}\`).toHaveLength(0);
    expect(store.emails).toHaveLength(0);
  });

});
