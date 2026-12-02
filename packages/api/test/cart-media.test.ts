import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestStore, sql, type TestStore } from './helpers.js';

// Integration coverage: real API + migrated SQL, using only synthetic catalog/cart rows.
// Qualification must supply an explicitly owned disposable database before helpers are imported.
// These cases never create a checkout or invoke a payment provider.
let store: TestStore | undefined;
let token: string;

function readyStore(): TestStore {
  if (!store) throw new Error('Cart media test store was not initialized');
  return store;
}

beforeAll(async () => {
  store = await createTestStore({ paymentsConnected: false });
  token = await store.token(['catalog:read', 'catalog:write']);
});

afterAll(async () => {
  try {
    if (store)
      await sql`delete from sellbase.stores where id = ${store.storeId} and slug like 'test-%'`;
  } finally {
    await sql.end();
  }
});

type VariantInput = { title: string; price_amount: number; inventory: { on_hand: number } };
type ProductFixture = { id: string; variants: { id: string; title: string }[] };
type CartItem = {
  id: string;
  variant_id: string;
  image_url: string | null;
  unit_price_amount: number;
  quantity: number;
  total_amount: number;
};

async function product(title: string, variants: VariantInput[]): Promise<ProductFixture> {
  const result = await readyStore().request('POST', '/products', {
    token,
    body: { type: 'physical', title, status: 'active', variants },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body as ProductFixture;
}

async function media(productId: string, url: string, variantId?: string): Promise<string> {
  const result = await readyStore().request('POST', `/products/${productId}/media`, {
    token,
    body: { url, ...(variantId ? { variant_id: variantId } : {}) },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const item = (result.body.media as { id: string; url: string }[]).find((m) => m.url === url);
  if (!item) throw new Error('Created test media was not returned');
  return item.id;
}

async function cartToken(): Promise<string> {
  const result = await readyStore().request('POST', '/storefront/carts', { body: {} });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body.token as string;
}

async function add(cart: string, variantId: string, quantity = 1) {
  const result = await readyStore().request('POST', `/storefront/carts/${cart}/items`, {
    body: { variant_id: variantId, quantity },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body;
}

describe('cart item images', () => {
  it('uses each selected variant image and keeps the first product image as the fallback', async () => {
    const p = await product('Cart image variants', [
      { title: 'Small', price_amount: 1000, inventory: { on_hand: 2 } },
      { title: 'Large', price_amount: 1500, inventory: { on_hand: 3 } },
      { title: 'Unassigned', price_amount: 2000, inventory: { on_hand: 1 } },
    ]);
    const small = p.variants.find((variant) => variant.title === 'Small');
    const large = p.variants.find((variant) => variant.title === 'Large');
    const unassigned = p.variants.find((variant) => variant.title === 'Unassigned');
    if (!small || !large || !unassigned) throw new Error('Expected three named test variants');
    const fallback = 'https://images.example.test/product-front.png';
    const smallImage = 'https://images.example.test/small-front.png';
    const largeImage = 'https://images.example.test/large-back.png';
    await media(p.id, fallback);
    await media(p.id, smallImage, small.id);
    await media(p.id, largeImage, large.id);
    await media(p.id, 'https://images.example.test/large-detail.png', large.id);

    const cart = await cartToken();
    await add(cart, small.id, 2);
    await add(cart, large.id);
    const added = await add(cart, unassigned.id);
    expect(added.items).toHaveLength(3);
    const assertImages = (items: CartItem[]) => {
      expect(items.find((item) => item.variant_id === small.id)).toMatchObject({
        image_url: smallImage,
        unit_price_amount: 1000,
        quantity: 2,
        total_amount: 2000,
      });
      expect(items.find((item) => item.variant_id === large.id)).toMatchObject({
        image_url: largeImage,
        unit_price_amount: 1500,
      });
      expect(items.find((item) => item.variant_id === unassigned.id)).toMatchObject({
        image_url: fallback,
        unit_price_amount: 2000,
        quantity: 1,
        total_amount: 2000,
      });
    };
    assertImages(added.items);
    expect(added.totals.subtotal_amount).toBe(5500);
    const largeLine = (added.items as CartItem[]).find((item) => item.variant_id === large.id);
    if (!largeLine) throw new Error('Expected Large cart line');
    const updated = await readyStore().request(
      'PATCH',
      `/storefront/carts/${cart}/items/${largeLine.id}`,
      {
        body: { quantity: 2 },
      },
    );
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.totals.subtotal_amount).toBe(7000);
    const reloaded = await readyStore().request('GET', `/storefront/carts/${cart}`);
    expect(reloaded.status, JSON.stringify(reloaded.body)).toBe(200);
    expect(reloaded.body.items).toHaveLength(3);
    assertImages(reloaded.body.items);
    expect(
      (reloaded.body.items as CartItem[]).find((item) => item.variant_id === large.id),
    ).toMatchObject({ id: largeLine.id, quantity: 2, total_amount: 3000 });
  });

  it('falls back to a product image when the selected variant only has video media', async () => {
    const p = await product('Cart media fallback', [
      { title: 'Video variant', price_amount: 1200, inventory: { on_hand: 1 } },
    ]);
    const variant = p.variants[0]!;
    const videoId = await media(p.id, 'https://images.example.test/variant-video.mp4', variant.id);
    const updated = await sql`
      update sellbase.product_media set kind = 'video'
       where id = ${videoId} and product_id = ${p.id} and store_id = ${readyStore().storeId}
       returning id`;
    expect(updated).toHaveLength(1);
    const fallback = 'https://images.example.test/fallback.png';
    await media(p.id, fallback);
    const result = await add(await cartToken(), variant.id);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      variant_id: variant.id,
      image_url: fallback,
      unit_price_amount: 1200,
      quantity: 1,
    });
  });

  it('returns no thumbnail when the product has no images and does not borrow another product image', async () => {
    const other = await product('Other product with an image', [
      { title: 'Other', price_amount: 500, inventory: { on_hand: 1 } },
    ]);
    await media(other.id, 'https://images.example.test/other-product.png');
    const empty = await product('Product without images', [
      { title: 'Empty', price_amount: 800, inventory: { on_hand: 1 } },
    ]);
    const result = await add(await cartToken(), empty.variants[0]!.id);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      variant_id: empty.variants[0]!.id,
      image_url: null,
      unit_price_amount: 800,
      quantity: 1,
    });
  });
});
