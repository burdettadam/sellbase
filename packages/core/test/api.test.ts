import { describe, expect, it } from 'vitest';
import { adminVariantView, buildOpenApi, routeList, routes } from '../src/index.js';

describe('route contracts', () => {
  it('have unique ids and unique method+path pairs', () => {
    const ids = routeList.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    const keys = routeList.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('declare a params schema for exactly the path placeholders', () => {
    for (const r of routeList) {
      const placeholders = [...r.path.matchAll(/:([a-z_]+)/g)].map((m) => m[1]).sort();
      const declared = Object.keys(r.params?.shape ?? {}).sort();
      expect(declared, r.id).toEqual(placeholders);
    }
  });

  it('keep storefront routes public and everything else behind staff auth', () => {
    for (const r of routeList) {
      expect(r.auth.kind, r.id).toBe(r.path.startsWith('/storefront') ? 'public' : 'staff');
    }
  });

  it('validate request bodies with the shared schemas', () => {
    const body = routes.checkoutStart.body;
    expect(
      body.safeParse({
        cart_token: 'x'.repeat(24),
        email: 'A@B.com',
        success_url: 'https://a.dev/ok',
        cancel_url: 'https://a.dev/no',
      }).data?.email,
    ).toBe('a@b.com');
    expect(body.safeParse({ cart_token: 'short', email: 'a@b.com' }).success).toBe(false);
  });

  it('accepts distinct fulfillment item ids and preserves omitted and empty items', () => {
    const body = routes.orderFulfill.body;
    const items = [
      { order_item_id: '00000000-0000-4000-8000-000000000001', quantity: 2 },
      { order_item_id: '00000000-0000-4000-8000-000000000002', quantity: 2 },
    ];
    expect(body.parse({ items })).toEqual({ items, notify_customer: true });
    expect(body.parse({})).toEqual({ notify_customer: true });
    expect(body.parse({ items: [] })).toEqual({ items: [], notify_customer: true });
  });

  it.each([2, 3])(
    'rejects repeated fulfillment item ids when the second quantity is %i',
    (quantity) => {
      const orderItemId = '00000000-0000-4000-8000-000000000001';
      const result = routes.orderFulfill.body.safeParse({
        items: [
          { order_item_id: orderItemId, quantity: 2 },
          { order_item_id: orderItemId, quantity },
        ],
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([
        expect.objectContaining({
          path: ['items'],
          message: 'Each order_item_id must appear only once.',
        }),
      ]);
    },
  );

  it('keeps customs codes in admin responses and accepts older responses without them', () => {
    const physical = {
      weight_g: 120,
      length_cm: 10,
      width_cm: 8,
      height_cm: 3,
      requires_shipping: true,
      hs_code: '6505.00',
    };
    expect(adminVariantView.shape.physical.parse(physical)).toEqual(physical);
    expect(
      adminVariantView.shape.physical.parse({ ...physical, hs_code: null })?.hs_code,
    ).toBeNull();
    const older = Object.fromEntries(Object.entries(physical).filter(([key]) => key !== 'hs_code'));
    expect(adminVariantView.shape.physical.parse(older)).not.toHaveProperty('hs_code');
  });

  it('retains shipping quote totals and accepts older rates without totals', () => {
    const rate = {
      id: 'manual:flat',
      carrier: 'manual',
      service: 'Delivery',
      amount: 9900,
      currency: 'USD',
      requires_address: true,
    };
    const totals = {
      currency: 'USD',
      subtotal_amount: 34900,
      discount_amount: 0,
      shipping_amount: 9900,
      tax_mode: 'inclusive',
      tax_amount: 6179,
      total_amount: 44800,
    };
    const response = routes.cartShippingRates.response;
    expect(response.parse({ rates: [rate] })).toEqual({ rates: [rate] });
    expect(response.parse({ rates: [{ ...rate, totals }] })).toEqual({
      rates: [{ ...rate, totals }],
    });
    expect(
      response.safeParse({ rates: [{ ...rate, totals: { ...totals, tax_amount: -1 } }] }).success,
    ).toBe(false);
  });
});

describe('buildOpenApi', () => {
  const doc = buildOpenApi('0.1.0') as {
    openapi: string;
    paths: Record<
      string,
      Record<
        string,
        { operationId: string; parameters: { name: string; in: string }[]; security: unknown[] }
      >
    >;
    components: { securitySchemes: Record<string, Record<string, unknown>> };
  };

  it('emits OpenAPI 3.1 with every route', () => {
    expect(doc.openapi).toBe('3.1.0');
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p));
    expect(ops.map((o) => o.operationId).sort()).toEqual(routeList.map((r) => r.id).sort());
  });

  it('uses {param} paths and documents Idempotency-Key on mutations', () => {
    const op = doc.paths['/storefront/carts/{token}/items/{item_id}']?.patch;
    expect(op?.parameters.filter((p) => p.in === 'path').map((p) => p.name)).toEqual([
      'token',
      'item_id',
    ]);
    expect(op?.parameters.some((p) => p.name === 'Idempotency-Key')).toBe(true);
  });

  it('marks public and scoped operations', () => {
    expect(doc.paths['/storefront/checkout']?.post?.security).toEqual([]);
    expect(doc.paths['/products']?.post?.security).toEqual([
      { bearerAuth: ['catalog:write'] },
      { sellbaseToken: ['catalog:write'] },
    ]);
    expect(doc.paths['/doctor']?.get?.security).toEqual([
      { bearerAuth: [] },
      { sellbaseToken: [] },
    ]);
  });

  it('documents staff JWTs and the full API-token Authorization value separately', () => {
    expect(doc.components.securitySchemes.bearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
    expect(doc.components.securitySchemes.sellbaseToken).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'Authorization',
    });
    expect(doc.components.securitySchemes.sellbaseToken?.description).toContain(
      'Sellbase sb_live_',
    );
  });

  it('is serializable JSON', () => {
    expect(() => JSON.parse(JSON.stringify(doc))).not.toThrow();
  });
});
