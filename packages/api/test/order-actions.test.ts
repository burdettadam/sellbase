import { API_TOKEN_AUTH_SCHEME } from '@sellbase/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp, runJobs } from '../src/index.js';
import { createTestStore, sendWebhook, sql, type TestStore } from './helpers.js';

let s: TestStore;
let token: string;
let teeVariant: string;

/** A paid order with 3 T-shirts and 1 e-book, created through checkout + webhook. */
async function paidOrder() {
  const cart = await s.request('POST', '/storefront/carts', { body: {} });
  const ebook = await s.request('GET', '/storefront/products/ebook-acciones');
  await s.request('POST', `/storefront/carts/${cart.body.token}/items`, {
    body: { variant_id: teeVariant, quantity: 3 },
  });
  await s.request('POST', `/storefront/carts/${cart.body.token}/items`, {
    body: { variant_id: ebook.body.variants[0].id },
  });
  const checkout = await s.request('POST', '/storefront/checkout', {
    body: {
      cart_token: cart.body.token,
      email: 'buyer@test.dev',
      shipping_rate_id: 'manual:flat',
      shipping_address: { line1: 'A 1', city: 'CDMX', postal_code: '06600', country: 'MX' },
      success_url: 'https://shop.test/ok',
      cancel_url: 'https://shop.test/no',
    },
  });
  expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
  const checkoutId = checkout.body.checkout_session_id as string;
  const total = s.payments.created.at(-1)?.amount_total ?? 0;
  expect(total).toBeGreaterThan(0);
  const eventId = `evt_${crypto.randomUUID()}`;
  const paid = await sendWebhook(s, {
    id: eventId,
    data: {
      type: 'checkout.paid',
      provider_event_id: eventId,
      checkout_session_id: checkoutId,
      provider_payment_id: `pi_${crypto.randomUUID()}`,
      method: 'card',
      amount: total,
      currency: 'MXN',
      raw: {},
    },
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(200);
  expect(paid.body.outcome).toBe('order_placed');
  await runJobs(s.deps, { storeId: s.storeId });
  // The shared store contains earlier orders. Resolve this checkout's order
  // directly instead of depending on list order or timestamp/UUID tie-breakers.
  const orders = await sql<
    {
      id: string;
      number: number;
      amount_paid: number;
      amount_refunded: number;
      payment_status: string;
    }[]
  >`
    select id, number, amount_paid, amount_refunded, payment_status from sellbase.orders
     where checkout_session_id = ${checkoutId} and store_id = ${s.storeId}`;
  expect(orders).toHaveLength(1);
  const order = orders[0]!;
  expect(order).toMatchObject({
    amount_paid: total,
    amount_refunded: 0,
    payment_status: 'paid',
  });
  const status = await s.request('GET', `/storefront/checkout/${checkoutId}`);
  expect(status.status, JSON.stringify(status.body)).toBe(200);
  expect(status.body).toMatchObject({
    checkout_session_id: checkoutId,
    status: 'paid',
    order: { number: order.number, amount_paid: total, payment_status: 'paid' },
  });
  return { id: order.id, total };
}

const stock = async () =>
  (await s.request('GET', '/storefront/products/playera-acciones')).body.variants[0]
    .available_quantity;

beforeAll(async () => {
  s = await createTestStore();
  token = await s.token([
    ...(await import('@sellbase/core')).DEFAULT_AGENT_SCOPES,
    'refunds:write',
  ]);
  const tee = await s.request('POST', '/products', {
    token,
    body: {
      type: 'physical',
      title: 'Playera Acciones',
      status: 'active',
      variants: [{ price_amount: 30000, inventory: { on_hand: 20 } }],
    },
  });
  teeVariant = tee.body.variants[0].id;
  const ebook = await s.request('POST', '/products', {
    token,
    body: {
      type: 'digital',
      title: 'Ebook Acciones',
      status: 'active',
      variants: [{ price_amount: 10000 }],
    },
  });
  await s.request('POST', `/variants/${ebook.body.variants[0].id}/digital-assets`, {
    token,
    body: { file_name: 'e.pdf', content_base64: 'JVBERg==' },
  });
});

afterAll(async () => {
  await sql.end();
});

describe('fulfill', () => {
  it('rejects duplicate fulfillment items before changing the order or recording shipment effects', async () => {
    const { id } = await paidOrder();
    const before = await s.request('GET', `/orders/${id}`, { token });
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body).toMatchObject({
      status: 'open',
      payment_status: 'paid',
      fulfillment_status: 'partially_fulfilled',
    });
    const tee = before.body.items.find(
      (item: { fulfillment_type: string }) => item.fulfillment_type === 'shipment',
    );
    expect(tee).toMatchObject({ quantity: 3, fulfilled_quantity: 0 });
    const inventoryBefore = await sql`
      select * from sellbase.inventory_levels where store_id = ${s.storeId}
       order by variant_id, location_id`;
    expect(inventoryBefore).toHaveLength(1);

    const rejected = await s.request('POST', `/orders/${id}/fulfillments`, {
      token,
      body: {
        items: [
          { order_item_id: tee.id, quantity: 2 },
          { order_item_id: tee.id, quantity: 3 },
        ],
        carrier: 'Estafeta',
        tracking_number: 'DUPLICATE',
      },
    });
    expect.soft(rejected.status, JSON.stringify(rejected.body)).toBe(400);
    expect.soft(rejected.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        details: {
          issues: [{ path: 'items', message: 'Each order_item_id must appear only once.' }],
        },
      },
    });
    const after = await s.request('GET', `/orders/${id}`, { token });
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect.soft(after.body).toEqual(before.body);
    const inventoryAfter = await sql`
      select * from sellbase.inventory_levels where store_id = ${s.storeId}
       order by variant_id, location_id`;
    expect.soft(inventoryAfter).toEqual(inventoryBefore);
    const [effects] = await sql<
      { fulfillments: number; shipments: number; timeline: number; audit: number; events: number }[]
    >`
      select
        (select count(*)::int from sellbase.fulfillments
          where order_id = ${id} and type = 'shipment') as fulfillments,
        (select count(*)::int from sellbase.shipments s
          join sellbase.fulfillments f on f.id = s.fulfillment_id
          where f.order_id = ${id}) as shipments,
        (select count(*)::int from sellbase.order_events
          where order_id = ${id} and type = 'fulfillment.created') as timeline,
        (select count(*)::int from sellbase.audit_log
          where entity = 'order' and entity_id = ${id}
            and action = 'fulfillment.created') as audit,
        (select count(*)::int from sellbase.events
          where entity = 'order' and entity_id = ${id}
            and type in ('fulfillment.shipped', 'order.completed')) as events`;
    expect.soft(effects).toEqual({
      fulfillments: 0,
      shipments: 0,
      timeline: 0,
      audit: 0,
      events: 0,
    });
  });

  it('ships part, then the rest, completing the order and emailing tracking', async () => {
    const { id } = await paidOrder();
    const detail = await s.request('GET', `/orders/${id}`, { token });
    const tee = detail.body.items.find(
      (i: { fulfillment_type: string }) => i.fulfillment_type === 'shipment',
    );

    const partial = await s.request('POST', `/orders/${id}/fulfillments`, {
      token,
      body: {
        items: [{ order_item_id: tee.id, quantity: 1 }],
        carrier: 'Estafeta',
        tracking_number: 'EST1',
        tracking_url: 'https://track.test/EST1',
      },
    });
    expect(partial.status, JSON.stringify(partial.body)).toBe(200);
    expect(partial.body.fulfillment_status).toBe('partially_fulfilled');
    const partialShipment = partial.body.fulfillments.find(
      (f: { type: string }) => f.type === 'shipment',
    );
    expect(partialShipment).toBeDefined();
    expect(partialShipment.shipment).toMatchObject({
      carrier: 'Estafeta',
      tracking_number: 'EST1',
      tracking_url: 'https://track.test/EST1',
    });

    const tooMany = await s.request('POST', `/orders/${id}/fulfillments`, {
      token,
      body: { items: [{ order_item_id: tee.id, quantity: 5 }] },
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error.hint).toContain('quantity ≤ 2');

    const rest = await s.request('POST', `/orders/${id}/fulfillments`, { token, body: {} });
    expect(rest.body).toMatchObject({ fulfillment_status: 'fulfilled', status: 'completed' });

    const restShipment = rest.body.fulfillments.find(
      (f: { id: string; type: string }) =>
        f.type === 'shipment' && f.id !== partialShipment.id,
    );
    expect(restShipment).toBeDefined();
    expect(restShipment.shipment).toMatchObject({
      carrier: null,
      tracking_number: null,
      tracking_url: null,
    });
    const events = await sql<{ id: string; fulfillment_id: string }[]>`
      select id, payload->>'fulfillment_id' as fulfillment_id
        from sellbase.events
       where store_id = ${s.storeId} and entity = 'order' and entity_id = ${id}
         and type = 'fulfillment.shipped'`;
    expect(events).toHaveLength(2);
    const partialEvent = events.find((event) => event.fulfillment_id === partialShipment.id);
    const restEvent = events.find((event) => event.fulfillment_id === restShipment.id);
    expect(partialEvent).toBeDefined();
    expect(restEvent).toBeDefined();

    // Delivery has no FIFO contract. Process the second shipment's event first
    // and require each notification to retain its own shipment's tracking data.
    await sql`
      update sellbase.events
         set created_at = case when id = ${restEvent!.id}
           then now() - interval '1 second' else now() end
       where store_id = ${s.storeId} and id in (${partialEvent!.id}, ${restEvent!.id})`;
    await runJobs(s.deps, { storeId: s.storeId });
    const shipped = s.emails.filter((message) => message.subject.includes('va en camino'));
    expect(shipped).toHaveLength(2);
    for (const event of events) {
      const messages = shipped.filter(
        (message) => message.idempotency_key === `order_shipped-${event.id}`,
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]?.to).toBe('buyer@test.dev');
      expect(messages[0]?.subject).toContain(`#${detail.body.number}`);
      if (event.fulfillment_id === partialShipment.id) {
        expect(messages[0]?.html).toContain('https://track.test/EST1');
        expect(messages[0]?.text).toContain('EST1');
        expect(messages[0]?.text).toContain('Estafeta');
      } else {
        expect(messages[0]?.html).not.toContain('https://track.test/EST1');
        expect(messages[0]?.text).not.toContain('EST1');
        expect(messages[0]?.text).not.toContain('Estafeta');
      }
    }

    const nothing = await s.request('POST', `/orders/${id}/fulfillments`, { token, body: {} });
    expect(nothing.status).toBe(409);
  });
});

describe('refund', () => {
  it('refunds partially, refuses more than was paid, and never twice on retry', async () => {
    const { id, total } = await paidOrder();
    const first = await s.request('POST', `/orders/${id}/refunds`, {
      token,
      body: { amount: 10000, reason: 'ebook no descargado', confirm: true },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({
      amount_refunded: 10000,
      payment_status: 'partially_refunded',
    });
    expect(first.body.refunds[0]).toMatchObject({ amount: 10000, status: 'succeeded' });

    const tooMuch = await s.request('POST', `/orders/${id}/refunds`, {
      token,
      body: { amount: total, reason: 'x', confirm: true },
    });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error.details.refundable).toBe(total - 10000);

    const key = crypto.randomUUID();
    const before = s.payments.refunds.length;
    const rest = await s.request('POST', `/orders/${id}/refunds`, {
      token,
      body: { reason: 'resto', confirm: true },
      headers: { 'idempotency-key': key },
    });
    const retry = await s.request('POST', `/orders/${id}/refunds`, {
      token,
      body: { reason: 'resto', confirm: true },
      headers: { 'idempotency-key': key },
    });
    expect(retry.body.amount_refunded).toBe(rest.body.amount_refunded);
    expect(s.payments.refunds.length - before).toBe(1);
    expect(rest.body.payment_status).toBe('refunded');

    await runJobs(s.deps, { storeId: s.storeId });
    expect(
      s.emails.some((m) => m.subject.includes('Reembolso') && m.text.includes('$100.00')),
    ).toBe(true);
  });

  it('requires confirm and the refunds:write scope', async () => {
    const { id } = await paidOrder();
    const unconfirmed = await s.request('POST', `/orders/${id}/refunds`, {
      token,
      body: { reason: 'x' },
    });
    expect(unconfirmed.status).toBe(400);
    const agent = await s.token();
    const denied = await s.request('POST', `/orders/${id}/refunds`, {
      token: agent,
      body: { reason: 'x', confirm: true },
    });
    expect(denied.status).toBe(403);
    expect(denied.body.error.details.required_scope).toBe('refunds:write');
  });
});

describe('cancel', () => {
  it('rejects a stale concurrent cancellation before restocking twice', async () => {
    const before = await stock();
    const { id } = await paidOrder();
    expect(await stock()).toBe(before - 3);

    function gate() {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    }

    const entered = [gate(), gate()];
    const proceed = [gate(), gate()];
    let transactions = 0;
    // refund:false leaves one business transaction per request. Pause after each
    // early status check, then run the real SQL transaction and SELECT FOR UPDATE.
    const gatedSql = new Proxy(sql, {
      get(target, property, receiver) {
        if (property !== 'begin') return Reflect.get(target, property, receiver) as unknown;
        return async (...args: unknown[]) => {
          const index = transactions++;
          const ready = entered[index];
          const next = proceed[index];
          if (!ready || !next) throw new Error('Unexpected cancellation transaction');
          ready.release();
          await next.promise;
          return Reflect.apply(target.begin, target, args) as Promise<unknown>;
        };
      },
    });
    const api = createApiApp(
      { ...s.deps, sql: gatedSql },
      { validateResponses: true, rateLimitPerMinute: 10_000 },
    );
    const firstKey = crypto.randomUUID();
    const secondKey = crypto.randomUUID();
    const cancel = (key: string, reason: string) =>
      Promise.resolve(
        api.request(`/sellbase-api/v1/orders/${id}/cancel`, {
          method: 'POST',
          headers: {
            authorization: `${API_TOKEN_AUTH_SCHEME} ${token}`,
            'content-type': 'application/json',
            'Idempotency-Key': key,
          },
          body: JSON.stringify({
            reason,
            restock: true,
            refund: false,
            notify_customer: false,
            confirm: true,
          }),
        }),
      );
    // Fail promptly if a response bypasses the expected transaction gate.
    const reached = (ready: Promise<void>, response: Promise<Response>) =>
      Promise.race([
        ready,
        response.then((res) => {
          throw new Error(`Cancellation returned ${res.status} before its transaction gate`);
        }),
      ]);
    const requests: Promise<Response>[] = [];
    try {
      const first = cancel(firstKey, 'First cancellation');
      requests.push(first);
      await reached(entered[0]!.promise, first);
      const second = cancel(secondKey, 'Stale cancellation');
      requests.push(second);
      await reached(entered[1]!.promise, second);
      expect(transactions).toBe(2);
      const [initial] = await sql<{ status: string }[]>`
        select status from sellbase.orders where id = ${id}`;
      expect(initial?.status).toBe('open');

      proceed[0]!.release();
      const firstResponse = await first;
      const firstBody = (await firstResponse.json()) as { status: string };
      expect(firstResponse.status, JSON.stringify(firstBody)).toBe(200);
      expect(firstBody.status).toBe('cancelled');
      expect(await stock()).toBe(before);
      const [committed] = await sql<{ status: string; cancel_reason: string }[]>`
        select status, cancel_reason from sellbase.orders where id = ${id}`;
      expect(committed).toEqual({
        status: 'cancelled',
        cancel_reason: 'First cancellation',
      });

      // Both prechecks saw open; the second transaction now locks cancelled.
      proceed[1]!.release();
      const secondResponse = await second;
      const secondBody = (await secondResponse.json()) as {
        error?: { code: string };
      };
      expect.soft(secondResponse.status, JSON.stringify(secondBody)).toBe(409);
      expect.soft(secondBody.error?.code).toBe('INVALID_TRANSITION');

      const replay = await cancel(firstKey, 'First cancellation');
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(firstBody);
      expect(transactions).toBe(2);
      expect.soft(await stock()).toBe(before);
      const [finalOrder] = await sql<{ status: string; cancel_reason: string }[]>`
        select status, cancel_reason from sellbase.orders where id = ${id}`;
      expect.soft(finalOrder).toEqual(committed);
      const [effects] = await sql<{ timeline: number; audit: number; events: number }[]>`
        select
          (select count(*)::int from sellbase.order_events
            where order_id = ${id} and type = 'order.cancelled') as timeline,
          (select count(*)::int from sellbase.audit_log
            where entity = 'order' and entity_id = ${id}
              and action = 'order.cancelled') as audit,
          (select count(*)::int from sellbase.events
            where entity = 'order' and entity_id = ${id}
              and type = 'order.cancelled') as events`;
      expect.soft(effects).toEqual({ timeline: 1, audit: 1, events: 1 });
    } finally {
      for (const next of proceed) next.release();
      await Promise.allSettled(requests);
    }
  });

  it('cancels with refund and restock, revokes downloads and emails the customer', async () => {
    const before = await stock();
    const { id, total } = await paidOrder();
    expect(await stock()).toBe(before - 3);

    const res = await s.request('POST', `/orders/${id}/cancel`, {
      token,
      body: { reason: 'cliente se arrepintió', refund: true, confirm: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'cancelled',
      payment_status: 'refunded',
      amount_refunded: total,
      cancel_reason: 'cliente se arrepintió',
    });
    expect(await stock()).toBe(before);

    const [grant] = await sql<
      { expired: boolean }[]
    >`select expires_at <= now() as expired from sellbase.digital_grants where order_id = ${id}`;
    expect(grant?.expired).toBe(true);

    const cancellations = await sql<
      { id: string; payload: { notify: boolean; refunded_amount: number } }[]
    >`
      select id, payload from sellbase.events
       where store_id = ${s.storeId} and entity = 'order' and entity_id = ${id}
         and type = 'order.cancelled'`;
    expect(cancellations).toHaveLength(1);
    expect(cancellations[0]?.payload).toEqual({ notify: true, refunded_amount: total });

    await runJobs(s.deps, { storeId: s.storeId });
    const emails = s.emails.filter(
      (message) => message.idempotency_key === `order_cancelled-${cancellations[0]!.id}`,
    );
    expect(emails).toHaveLength(1);
    expect(emails[0]?.text).toContain('reembolsamos');

    const again = await s.request('POST', `/orders/${id}/cancel`, {
      token,
      body: { reason: 'x', confirm: true },
    });
    expect(again.status).toBe(409);
  });

  it('agents without refunds:write can cancel but not refund', async () => {
    const { id } = await paidOrder();
    const agent = await s.token();
    const res = await s.request('POST', `/orders/${id}/cancel`, {
      token: agent,
      body: { reason: 'x', refund: true, confirm: true },
    });
    expect(res.status).toBe(403);
    const ok = await s.request('POST', `/orders/${id}/cancel`, {
      token: agent,
      body: { reason: 'x', confirm: true },
    });
    expect(ok.body.status).toBe('cancelled');
  });
});

describe('notes and notifications', () => {
  it('adds notes to the timeline and resends the confirmation', async () => {
    const { id } = await paidOrder();
    const note = await s.request('POST', `/orders/${id}/notes`, {
      token,
      body: { note: 'Regalo: sin factura' },
    });
    expect(note.body.notes).toContain('Regalo: sin factura');
    expect(note.body.events.some((e: { type: string }) => e.type === 'note')).toBe(true);

    const count = s.emails.filter((m) => m.subject.includes('confirmado')).length;
    const resend = await s.request('POST', `/orders/${id}/notifications`, {
      token,
      body: { template: 'order_confirmation' },
    });
    expect(resend.body).toMatchObject({ queued: true, to: 'buyer@test.dev' });
    await runJobs(s.deps, { storeId: s.storeId });
    expect(s.emails.filter((m) => m.subject.includes('confirmado')).length).toBe(count + 1);
  });
});
