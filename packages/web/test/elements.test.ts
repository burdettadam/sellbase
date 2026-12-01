import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configure, defineElements, Sellbase } from '../src/index.js';
import { resetStore } from '../src/store.js';
import type { ShippingRate } from '@sellbase/sdk';

/** In-memory storefront API: two products, carts by token. */
let requiredConsent: string | null = null;
let shippingMode: 'merchant' | 'stripe_hosted' | undefined;
let storeDiscountMode: 'merchant' | 'stripe_hosted' | undefined;
let cartDiscountMode: 'merchant' | 'stripe_hosted' | undefined;
let discountCodes: string[] = [];
let cartTaxAmount = 0;
let cartTaxMode: 'inclusive' | 'exclusive' = 'inclusive';
let cartTotalAmount: number | undefined;
let shippingRateAmount = 9900;
let shippingTotals: ShippingRate['totals'] | null | undefined;
let rateResponseWait: Promise<void> | null = null;
let storeCurrency = 'MXN';
let requiresShipping = true;
let depositAmount: number | null = null;

function fakeApi() {
  const products: Record<string, unknown> = {
    espadin: {
      id: 'p1',
      slug: 'espadin',
      type: 'physical',
      title: 'Espadín',
      description: '',
      tags: [],
      image_url: null,
      image_alt: null,
      min_price_amount: 89000,
      max_price_amount: 89000,
      currency: 'MXN',
      seo: {},
      options: [],
      media: [],
      variants: [
        {
          id: 'v1',
          sku: 'E',
          title: 'Default',
          option_values: {},
          price_amount: 89000,
          compare_at_amount: null,
          currency: 'MXN',
          available: true,
          available_quantity: 10,
          service: null,
        },
      ],
    },
    playera: {
      id: 'p2',
      slug: 'playera',
      type: 'physical',
      title: 'Playera',
      description: '',
      tags: [],
      image_url: null,
      image_alt: null,
      min_price_amount: 30000,
      max_price_amount: 30000,
      currency: 'MXN',
      seo: {},
      options: [{ name: 'Talla', values: ['M', 'L'] }],
      media: [],
      variants: [
        {
          id: 'vm',
          sku: null,
          title: 'M',
          option_values: { Talla: 'M' },
          price_amount: 30000,
          compare_at_amount: null,
          currency: 'MXN',
          available: true,
          available_quantity: 3,
          service: null,
        },
        {
          id: 'vl',
          sku: null,
          title: 'L',
          option_values: { Talla: 'L' },
          price_amount: 30000,
          compare_at_amount: null,
          currency: 'MXN',
          available: false,
          available_quantity: 0,
          service: null,
        },
      ],
    },
  };
  const carts = new Map<string, { id: string; variant_id: string; quantity: number }[]>();
  const checkouts: unknown[] = [];
  const view = (token: string) => {
    const items = carts.get(token) ?? [];
    const total = items.reduce((n, i) => n + i.quantity * 89000, 0);
    return {
      token,
      currency: 'MXN',
      status: 'open',
      email: null,
      discount_codes: [...discountCodes],
      ...(cartDiscountMode ? { discount_mode: cartDiscountMode } : {}),
      rejected_discounts: [],
      requires_shipping: requiresShipping,
      items: items.map((i) => ({
        ...i,
        product_id: 'p1',
        product_slug: 'espadin',
        title: 'Espadín',
        variant_title: null,
        sku: null,
        image_url: null,
        unit_price_amount: 89000,
        subtotal_amount: i.quantity * 89000,
        discount_amount: 0,
        total_amount: i.quantity * 89000,
        available: true,
        booking: null,
      })),
      totals: {
        currency: 'MXN',
        subtotal_amount: total,
        discount_amount: 0,
        shipping_amount: 0,
        tax_amount: cartTaxAmount,
        tax_mode: cartTaxMode,
        total_amount: cartTotalAmount ?? total,
        deposit_amount: depositAmount,
      },
    };
  };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const fetchMock = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const path = url.pathname.replace(/.*\/v1/, '');
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const product = /^\/storefront\/products\/(.+)$/.exec(path);
    if (product)
      return products[product[1] ?? '']
        ? json(products[product[1] ?? ''])
        : json({ error: { code: 'NOT_FOUND', message: 'nope', hint: '' } }, 404);
    if (path === '/storefront/carts' && init.method === 'POST') {
      const token = `tok-${carts.size + 1}-xxxxxxxxxxxxxxxxxxxxx`;
      carts.set(token, []);
      return json(view(token));
    }
    const items = /^\/storefront\/carts\/([^/]+)\/items$/.exec(path);
    if (items) {
      const list = carts.get(items[1] ?? '') ?? [];
      list.push({ id: `i${list.length}`, variant_id: body.variant_id, quantity: body.quantity });
      return json(view(items[1] ?? ''));
    }
    const rates = /^\/storefront\/carts\/([^/]+)\/shipping-rates$/.exec(path);
    if (rates) {
      const quoted =
        shippingTotals === undefined
          ? {
              currency: 'MXN',
              subtotal_amount: 89000,
              discount_amount: 0,
              shipping_amount: 9900,
              tax_amount: 0,
              tax_mode: 'inclusive',
              total_amount: 98900,
            }
          : shippingTotals;
      const rateAmount = shippingRateAmount;
      const wait = rateResponseWait;
      if (wait) await wait;
      return json({
        rates: [
          {
            id: 'manual:flat',
            carrier: 'manual',
            service: 'Envío estándar',
            amount: rateAmount,
            currency: 'MXN',
            requires_address: true,
            ...(quoted ? { totals: quoted } : {}),
          },
        ],
      });
    }
    const discounts = /^\/storefront\/carts\/([^/]+)\/discounts(?:\/(.+))?$/.exec(path);
    if (discounts) {
      if (init.method === 'POST') discountCodes.push(body.code);
      if (init.method === 'DELETE')
        discountCodes = discountCodes.filter(
          (code) => code !== decodeURIComponent(discounts[2] ?? ''),
        );
      return json(view(discounts[1] ?? ''));
    }
    const cart = /^\/storefront\/carts\/([^/]+)$/.exec(path);
    if (cart) return json(view(cart[1] ?? ''));
    if (path === '/storefront/store')
      return json({
        name: 'Tienda de prueba',
        logo_url: null,
        currency: storeCurrency,
        locale: 'es',
        contact_email: null,
        checkout: {
          required_consent: requiredConsent,
          ...(shippingMode ? { shipping_mode: shippingMode } : {}),
          ...(storeDiscountMode ? { discount_mode: storeDiscountMode } : {}),
        },
      });
    if (path === '/storefront/checkout') {
      checkouts.push(body);
      return json({
        mode: 'redirect',
        url: 'https://checkout.stripe.test/x',
        checkout_session_id: 's1',
        expires_at: new Date().toISOString(),
      });
    }
    if (path.startsWith('/storefront/checkout/'))
      return json({
        checkout_session_id: 's1',
        status: 'paid',
        order: {
          number: 1001,
          email: 'b***@test.dev',
          status: 'open',
          payment_status: 'paid',
          fulfillment_status: 'unfulfilled',
          currency: 'MXN',
          subtotal_amount: 89000,
          discount_amount: 0,
          shipping_amount: 9900,
          tax_amount: 0,
          total_amount: 98900,
          amount_paid: 98900,
          placed_at: new Date().toISOString(),
          items: [
            {
              title: 'Espadín',
              variant_title: null,
              quantity: 1,
              total_amount: 89000,
              fulfillment_type: 'shipment',
            },
          ],
          shipments: [],
          bookings: [],
          has_downloads: false,
        },
      });
    return json({ error: { code: 'NOT_FOUND', message: `no route ${path}`, hint: '' } }, 404);
  });
  return { fetchMock, checkouts };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle() {
  for (let i = 0; i < 10; i++) await tick();
}
async function settleQuote() {
  await new Promise((resolve) => setTimeout(resolve, 650));
  await settle();
}
const shadow = (selector: string) => document.querySelector(selector)?.shadowRoot as ShadowRoot;

let api: ReturnType<typeof fakeApi>;

beforeAll(() => {
  configure({ url: 'https://p.test/functions/v1/sellbase-api', anonKey: 'anon' });
  defineElements();
});

beforeEach(() => {
  requiredConsent = null;
  shippingMode = undefined;
  storeDiscountMode = undefined;
  cartDiscountMode = undefined;
  discountCodes = [];
  cartTaxAmount = 0;
  cartTaxMode = 'inclusive';
  cartTotalAmount = undefined;
  shippingRateAmount = 9900;
  shippingTotals = undefined;
  rateResponseWait = null;
  storeCurrency = 'MXN';
  requiresShipping = true;
  depositAmount = null;
  configure({ url: 'https://p.test/functions/v1/sellbase-api', anonKey: 'anon', locale: 'es' });
  api = fakeApi();
  vi.stubGlobal('fetch', api.fetchMock);
  localStorage.clear();
  resetStore();
  document.body.innerHTML = '<sellbase-cart-drawer></sellbase-cart-drawer>';
});

afterEach(() => vi.unstubAllGlobals());

describe('<sellbase-add-to-cart>', () => {
  it('shows the price from the API and adds to the cart, opening the drawer', async () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<sellbase-cart-button></sellbase-cart-button><sellbase-add-to-cart product="espadin"></sellbase-add-to-cart>',
    );
    await settle();
    const root = shadow('sellbase-add-to-cart');
    expect(root.querySelector('.price')?.textContent).toContain('890');
    (root.querySelector('[data-action="add"]') as HTMLButtonElement).click();
    await settle();
    expect(Sellbase.cart.count()).toBe(1);
    expect(localStorage.getItem('sellbase_cart_token')).toMatch(/^tok-/);
    const drawer = shadow('sellbase-cart-drawer');
    expect(drawer.querySelector('[role="dialog"]')).not.toBeNull();
    expect(drawer.textContent).toContain('Espadín');
    expect(shadow('sellbase-cart-button').querySelector('button')?.getAttribute('aria-label')).toBe(
      'Carrito, 1 artículo',
    );
    // Escape closes it.
    drawer
      .querySelector('.panel')
      ?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }),
      );
    await settle();
    expect(drawer.querySelector('[role="dialog"]')).toBeNull();
  });

  it('asks for an option and marks sold-out values', async () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<sellbase-add-to-cart product="playera"></sellbase-add-to-cart>',
    );
    await settle();
    const root = shadow('sellbase-add-to-cart');
    const button = () => root.querySelector('[data-action="add"]') as HTMLButtonElement;
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe('Elige una opción');
    expect(root.querySelector('[aria-label="L (agotado)"]')).not.toBeNull();
    (root.querySelector('[data-value="L"]') as HTMLButtonElement).click();
    await settle();
    expect(button().textContent).toBe('Agotado');
    (root.querySelector('[data-value="M"]') as HTMLButtonElement).click();
    await settle();
    expect(button().disabled).toBe(false);
  });

  it('explains an unknown product instead of breaking the page', async () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<sellbase-add-to-cart product="nada"></sellbase-add-to-cart>',
    );
    await settle();
    expect(shadow('sellbase-add-to-cart').querySelector('[role="alert"]')?.textContent).toBe(
      'No disponible',
    );
  });
});

describe('<sellbase-checkout>', () => {
  it.each([undefined, 'merchant'] as const)(
    'quotes shipping and keeps required consent for %s shipping mode',
    async (mode) => {
      shippingMode = mode;
      await Sellbase.cart.add('v1', 1);
      const assign = vi.fn();
      vi.stubGlobal('location', {
        ...window.location,
        assign,
        origin: 'https://tienda.test',
        pathname: '/checkout',
        search: '',
      });
      document.body.insertAdjacentHTML(
        'beforeend',
        '<sellbase-checkout consent="Confirmo que soy mayor de 18 años" success-url="/gracias"></sellbase-checkout>',
      );
      await settle();
      const root = shadow('sellbase-checkout');
      expect(root.textContent).toContain('Envío estándar');
      expect(root.querySelector('[data-total]')?.textContent).toBe('Se confirma al pagar');
      const pay = () => root.querySelector('button[type="submit"]') as HTMLButtonElement;
      expect(pay().disabled).toBe(true); // consent not given yet

      const set = (name: string, value: string) => {
        const el = root.querySelector(`[name="${name}"]`) as HTMLInputElement;
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      set('email', 'b@test.dev');
      set('first_name', 'Ana');
      set('line1', 'Av. Reforma 1');
      set('city', 'CDMX');
      set('state', 'CDMX');
      set('postal_code', '06600');
      const consent = root.querySelector('[name="consent"]') as HTMLInputElement;
      consent.checked = true;
      consent.dispatchEvent(new Event('change', { bubbles: true }));
      await settleQuote();
      expect(root.querySelector('[data-total]')?.textContent).toContain('989');
      expect(pay().disabled).toBe(false);
      root
        .querySelector('form[data-form="checkout"]')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      expect(api.checkouts[0]).toMatchObject({
        email: 'b@test.dev',
        shipping_rate_id: 'manual:flat',
        shipping_address: { line1: 'Av. Reforma 1', postal_code: '06600', country: 'MX' },
        consents: ['Confirmo que soy mayor de 18 años'],
        success_url: 'https://tienda.test/gracias',
      });
      expect(api.checkouts[0]).not.toHaveProperty('shipping_mode');
      expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/x');
    },
  );
});

describe('Stripe-hosted shipping checkout', () => {
  const shippingCalls = () =>
    api.fetchMock.mock.calls.filter(([url]) => url.endsWith('/shipping-rates'));
  const setInput = (root: ShadowRoot, name: string, value: string) => {
    const input = root.querySelector(`[name="${name}"]`) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const choosePayment = (root: ShadowRoot, value: 'full' | 'deposit') => {
    const input = root.querySelector(`[name="pay_mode"][value="${value}"]`) as HTMLInputElement;
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const submit = (root: ShadowRoot) =>
    root
      .querySelector('form[data-form="checkout"]')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const stubRedirect = () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      assign,
      origin: 'https://tienda.test',
      pathname: '/checkout',
      search: '',
    });
    return assign;
  };

  it.each(['es', 'en'] as const)(
    'collects contact/consent and delegates delivery with a provisional total (%s)',
    async (locale) => {
      shippingMode = 'stripe_hosted';
      requiredConsent = 'I accept the store terms';
      configure({ url: 'https://p.test/functions/v1/sellbase-api', anonKey: 'anon', locale });
      const assign = stubRedirect();
      await Sellbase.cart.add('v1', 1);
      document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
      await settle();
      const root = shadow('sellbase-checkout');
      const pay = () => root.querySelector('button[type="submit"]') as HTMLButtonElement;
      expect(root.textContent).toContain(
        locale === 'en'
          ? 'Choose delivery and enter your address on Stripe.'
          : 'Elige la entrega e ingresa tu dirección en Stripe.',
      );
      expect(root.textContent).toContain(
        locale === 'en'
          ? 'Review your final total on Stripe before confirming payment.'
          : 'Revisa el total final en Stripe antes de confirmar el pago.',
      );
      expect(
        root.querySelector('[data-total]')?.parentElement?.querySelector('dt')?.textContent,
      ).toBe(locale === 'en' ? 'Provisional amount' : 'Importe provisional');
      expect(root.querySelector('[name="line1"]')).toBeNull();
      expect(root.querySelector('[name="rate"]')).toBeNull();
      expect(root.querySelector('[name="email"]')?.hasAttribute('required')).toBe(true);
      expect(root.querySelector('[name="consent"]')?.hasAttribute('required')).toBe(true);
      expect(shippingCalls()).toHaveLength(0);
      expect(pay().disabled).toBe(true);

      setInput(root, 'email', 'hosted@test.dev');
      submit(root);
      await settle();
      expect(api.checkouts).toHaveLength(0);
      const consent = root.querySelector('[name="consent"]') as HTMLInputElement;
      consent.checked = true;
      consent.dispatchEvent(new Event('change', { bubbles: true }));
      expect(pay().disabled).toBe(false);
      expect(pay().textContent).toBe(locale === 'en' ? 'Continue to Stripe' : 'Continuar a Stripe');
      submit(root);
      await settle();
      expect(api.checkouts).toHaveLength(1);
      expect(api.checkouts[0]).toMatchObject({
        email: 'hosted@test.dev',
        shipping_mode: 'stripe_hosted',
        consents: ['I accept the store terms'],
        success_url: 'https://tienda.test/gracias',
      });
      expect(api.checkouts[0]).not.toHaveProperty('shipping_rate_id');
      expect(api.checkouts[0]).not.toHaveProperty('shipping_address');
      expect(api.checkouts[0]).not.toHaveProperty('pay_mode');
      expect(shippingCalls()).toHaveLength(0);
      expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/x');
    },
  );

  it('restores merchant address and rates for deposits and can switch back to hosted full payment', async () => {
    shippingMode = 'stripe_hosted';
    depositAmount = 20000;
    stubRedirect();
    await Sellbase.cart.add('v1', 1);
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    const root = shadow('sellbase-checkout');
    expect(shippingCalls()).toHaveLength(0);
    choosePayment(root, 'deposit');
    await settle();
    expect(shippingCalls()).toHaveLength(1);
    expect(root.querySelector('[name="line1"]')?.hasAttribute('required')).toBe(true);
    expect(root.textContent).toContain('Envío estándar');
    expect(root.textContent).not.toContain('Importe provisional');
    expect(root.querySelector('[data-total]')?.textContent).toBe('Se confirma al pagar');

    choosePayment(root, 'full');
    await settle();
    expect(root.querySelector('[name="line1"]')).toBeNull();
    expect(root.querySelector('[name="rate"]')).toBeNull();
    expect(root.textContent).toContain('Importe provisional');
    expect(root.querySelector('[data-total]')?.textContent).toContain('890');
    expect(shippingCalls()).toHaveLength(1);

    choosePayment(root, 'deposit');
    await settle();
    expect(shippingCalls()).toHaveLength(2);
    setInput(root, 'email', 'deposit@test.dev');
    setInput(root, 'first_name', 'Test');
    setInput(root, 'line1', 'Test Street 1');
    setInput(root, 'city', 'Test City');
    setInput(root, 'state', 'Test State');
    setInput(root, 'postal_code', '12345');
    await settleQuote();
    submit(root);
    await settle();
    expect(api.checkouts[0]).toMatchObject({
      pay_mode: 'deposit',
      shipping_rate_id: 'manual:flat',
      shipping_address: { line1: 'Test Street 1', postal_code: '12345', country: 'MX' },
    });
    expect(api.checkouts[0]).not.toHaveProperty('shipping_mode');
  });

  it('keeps merchant shipping when cart and configured store currencies differ', async () => {
    shippingMode = 'stripe_hosted';
    storeCurrency = 'USD'; // The fixture cart and its merchant quote remain MXN.
    const assign = stubRedirect();
    await Sellbase.cart.add('v1', 1);
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    const root = shadow('sellbase-checkout');
    expect(shippingCalls()).toHaveLength(1);
    expect(root.querySelector('[name="line1"]')?.hasAttribute('required')).toBe(true);
    expect(root.querySelector('[name="rate"]')).not.toBeNull();
    expect(root.textContent).toContain('Envío estándar');
    expect(root.textContent).not.toContain('Importe provisional');
    expect(root.textContent).not.toContain('Elige la entrega e ingresa tu dirección en Stripe.');

    setInput(root, 'email', 'currency@test.dev');
    setInput(root, 'first_name', 'Test');
    setInput(root, 'line1', 'Test Street 1');
    setInput(root, 'city', 'Test City');
    setInput(root, 'postal_code', '12345');
    await settleQuote();
    submit(root);
    await settle();
    expect(api.checkouts).toHaveLength(1);
    expect(api.checkouts[0]).toMatchObject({
      shipping_rate_id: 'manual:flat',
      shipping_address: { line1: 'Test Street 1', postal_code: '12345', country: 'MX' },
    });
    expect(api.checkouts[0]).not.toHaveProperty('shipping_mode');
    expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/x');
  });

  it('does not request hosted shipping for a cart without delivery', async () => {
    shippingMode = 'stripe_hosted';
    requiresShipping = false;
    stubRedirect();
    await Sellbase.cart.add('v1', 1);
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    const root = shadow('sellbase-checkout');
    expect(root.querySelector('[name="line1"]')).toBeNull();
    expect(root.querySelector('[name="rate"]')).toBeNull();
    expect(root.textContent).not.toContain('Importe provisional');
    expect(shippingCalls()).toHaveLength(0);
    setInput(root, 'email', 'digital@test.dev');
    submit(root);
    await settle();
    expect(api.checkouts).toHaveLength(1);
    expect(api.checkouts[0]).not.toHaveProperty('shipping_mode');
    expect(api.checkouts[0]).not.toHaveProperty('shipping_address');
    expect(api.checkouts[0]).not.toHaveProperty('shipping_rate_id');
  });
});

describe('Stripe-hosted promotion UI', () => {
  const discountCalls = () =>
    api.fetchMock.mock.calls.filter(
      ([url, init]) => url.endsWith('/discounts') && init?.method === 'POST',
    );
  const setInput = (root: ShadowRoot, name: string, value: string) => {
    const el = root.querySelector<HTMLInputElement>(`[name="${name}"]`);
    expect(el).not.toBeNull();
    if (!el) throw new Error('Expected checkout input');
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = (root: ShadowRoot) =>
    root
      .querySelector('form[data-form="checkout"]')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const choosePayment = (root: ShadowRoot, value: 'full' | 'deposit') => {
    const el = root.querySelector<HTMLInputElement>(`[name="pay_mode"][value="${value}"]`);
    expect(el).not.toBeNull();
    if (!el) throw new Error('Expected payment-mode input');
    el.checked = true;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const stubRedirect = () => {
    const assign = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      assign,
      origin: 'https://tienda.test',
      pathname: '/checkout',
      search: '',
    });
    return assign;
  };
  const enable = () => {
    storeDiscountMode = 'stripe_hosted';
    cartDiscountMode = 'stripe_hosted';
  };

  it.each(['es', 'en'] as const)(
    'hands digital-cart codes to Stripe only after consent and labels amounts provisional (%s)',
    async (locale) => {
      enable();
      requiresShipping = false;
      cartTaxAmount = 12000;
      requiredConsent = 'Accept the current policy';
      configure({ url: 'https://p.test/functions/v1/sellbase-api', anonKey: 'anon', locale });
      const assign = stubRedirect();
      await Sellbase.cart.add('v1', 1);
      document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
      await settle();
      const root = shadow('sellbase-checkout');
      expect(root.textContent).toContain(
        locale === 'en'
          ? 'Enter a promo code on Stripe.'
          : 'Ingresa un código promocional en Stripe.',
      );
      expect(root.textContent).toContain(
        locale === 'en'
          ? 'Review your final total on Stripe before confirming payment.'
          : 'Revisa el total final en Stripe antes de confirmar el pago.',
      );
      expect(
        root.querySelector('[data-tax]')?.parentElement?.querySelector('dt')?.textContent,
      ).toBe(locale === 'en' ? 'Estimated taxes' : 'Impuestos estimados');
      expect(
        root.querySelector('[data-total]')?.parentElement?.querySelector('dt')?.textContent,
      ).toBe(locale === 'en' ? 'Provisional amount' : 'Importe provisional');
      expect(root.querySelector('[name="line1"]')).toBeNull();
      expect(root.querySelector('[name="code"]')).toBeNull();
      setInput(root, 'email', 'promo@test.dev');
      submit(root);
      await settle();
      expect(api.checkouts).toHaveLength(0);
      const consent = root.querySelector('[name="consent"]') as HTMLInputElement;
      consent.checked = true;
      consent.dispatchEvent(new Event('change', { bubbles: true }));
      expect(root.querySelector('button[type="submit"]')?.textContent).toBe(
        locale === 'en' ? 'Continue to Stripe' : 'Continuar a Stripe',
      );
      submit(root);
      await settle();
      expect(api.checkouts).toHaveLength(1);
      expect(api.checkouts[0]).toMatchObject({
        discount_mode: 'stripe_hosted',
        email: 'promo@test.dev',
        consents: ['Accept the current policy'],
      });
      for (const key of ['shipping_mode', 'shipping_address', 'promotion_code', 'discount_code'])
        expect(api.checkouts[0]).not.toHaveProperty(key);
      expect(discountCalls()).toHaveLength(0);
      expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/x');
    },
  );

  it('combines eligible promotions with hosted delivery and omits merchant fields', async () => {
    enable();
    shippingMode = 'stripe_hosted';
    stubRedirect();
    await Sellbase.cart.add('v1', 1);
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    const root = shadow('sellbase-checkout');
    expect(root.textContent).toContain('Ingresa un código promocional en Stripe.');
    expect(root.textContent).toContain('Elige la entrega e ingresa tu dirección en Stripe.');
    expect(root.querySelector('[name="line1"]')).toBeNull();
    setInput(root, 'email', 'both@test.dev');
    submit(root);
    await settle();
    expect(api.checkouts[0]).toMatchObject({
      shipping_mode: 'stripe_hosted',
      discount_mode: 'stripe_hosted',
    });
    expect(api.checkouts[0]).not.toHaveProperty('shipping_address');
    expect(api.checkouts[0]).not.toHaveProperty('shipping_rate_id');
    expect(
      api.fetchMock.mock.calls.filter(([url]) => url.endsWith('/shipping-rates')),
    ).toHaveLength(0);
  });

  it('keeps an authoritative merchant delivery choice when only promotions use Stripe', async () => {
    enable();
    stubRedirect();
    await Sellbase.cart.add('v1', 1);
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    const root = shadow('sellbase-checkout');
    expect(root.textContent).toContain('Envío estándar');
    expect(root.textContent).toContain('Ingresa un código promocional en Stripe.');
    expect(root.textContent).toContain('Importe provisional');
    setInput(root, 'email', 'manual-promo@test.dev');
    setInput(root, 'first_name', 'Test');
    setInput(root, 'line1', 'Test Street 1');
    setInput(root, 'city', 'Test City');
    setInput(root, 'postal_code', '12345');
    await settleQuote();
    submit(root);
    await settle();
    expect(api.checkouts[0]).toMatchObject({
      discount_mode: 'stripe_hosted',
      shipping_rate_id: 'manual:flat',
      shipping_address: { line1: 'Test Street 1', postal_code: '12345', country: 'MX' },
    });
    expect(api.checkouts[0]).not.toHaveProperty('shipping_mode');
  });

  it.each([
    ['missing store flag', undefined, 'stripe_hosted', 'MXN'],
    ['missing cart flag', 'stripe_hosted', undefined, 'MXN'],
    ['merchant store', 'merchant', 'stripe_hosted', 'MXN'],
    ['unsupported cart', 'stripe_hosted', 'merchant', 'MXN'],
    ['currency mismatch', 'stripe_hosted', 'stripe_hosted', 'USD'],
  ] as const)('retains legacy checkout for %s', async (_label, storeMode, cartMode, currency) => {
    storeDiscountMode = storeMode;
    cartDiscountMode = cartMode;
    storeCurrency = currency;
    requiresShipping = false;
    stubRedirect();
    await Sellbase.cart.add('v1', 1);
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    const root = shadow('sellbase-checkout');
    expect(root.textContent).not.toContain('Ingresa un código promocional en Stripe.');
    expect(root.textContent).not.toContain('Importe provisional');
    setInput(root, 'email', 'legacy@test.dev');
    submit(root);
    await settle();
    expect(api.checkouts).toHaveLength(1);
    expect(api.checkouts[0]).not.toHaveProperty('discount_mode');
  });

  it('removes provider promotion mode for deposits and restores it for full-payment selection', async () => {
    enable();
    requiresShipping = false;
    depositAmount = 20000;
    stubRedirect();
    await Sellbase.cart.add('v1', 1);
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    const root = shadow('sellbase-checkout');
    expect(root.textContent).toContain('Ingresa un código promocional en Stripe.');
    choosePayment(root, 'deposit');
    expect(root.textContent).not.toContain('Ingresa un código promocional en Stripe.');
    expect(root.textContent).not.toContain('Importe provisional');
    expect(root.textContent).toContain('solo se aplican al pagar el total');
    choosePayment(root, 'full');
    expect(root.textContent).toContain('Ingresa un código promocional en Stripe.');
    expect(root.textContent).toContain('Importe provisional');
    choosePayment(root, 'deposit');
    setInput(root, 'email', 'deposit-promo@test.dev');
    submit(root);
    await settle();
    expect(api.checkouts[0]).toMatchObject({ pay_mode: 'deposit' });
    expect(api.checkouts[0]).not.toHaveProperty('discount_mode');
    expect(discountCalls()).toHaveLength(0);
  });

  it.each(['es', 'en'] as const)(
    'hides local cart entry but preserves existing-code removal and estimated tax (%s)',
    async (locale) => {
      enable();
      discountCodes = ['OLD-CODE'];
      cartTaxAmount = 12000;
      configure({ url: 'https://p.test/functions/v1/sellbase-api', anonKey: 'anon', locale });
      await Sellbase.cart.add('v1', 1);
      Sellbase.cart.open();
      await settle();
      const root = shadow('sellbase-cart-drawer');
      expect(root.querySelector('form[data-form="discount"]')).toBeNull();
      expect(root.textContent).toContain(
        locale === 'en'
          ? 'Enter a promo code on Stripe.'
          : 'Ingresa un código promocional en Stripe.',
      );
      expect(root.textContent).toContain(
        locale === 'en' ? 'Estimated included tax:' : 'Impuestos incluidos estimados:',
      );
      expect(root.textContent).toContain(
        locale === 'en' ? 'Provisional amount' : 'Importe provisional',
      );
      const remove = root.querySelector<HTMLButtonElement>('[data-action="remove-code"]');
      expect(remove?.dataset.code).toBe('OLD-CODE');
      remove?.click();
      await settle();
      expect(
        api.fetchMock.mock.calls.filter(
          ([url, init]) => url.endsWith('/discounts/OLD-CODE') && init?.method === 'DELETE',
        ),
      ).toHaveLength(1);
      expect(discountCalls()).toHaveLength(0);
      expect(root.querySelector('[data-action="remove-code"]')).toBeNull();
    },
  );

  it('blocks programmatic local-code submissions in both cart and checkout for a Stripe cart', async () => {
    enable();
    requiresShipping = false;
    await Sellbase.cart.add('v1', 1);
    Sellbase.cart.open();
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    for (const selector of ['sellbase-cart-drawer', 'sellbase-checkout']) {
      const form = document.createElement('form');
      form.dataset.form = 'discount';
      form.innerHTML = '<input name="code" value="SHOULD-NOT-APPLY">';
      shadow(selector).append(form);
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
    await settle();
    expect(discountCalls()).toHaveLength(0);
    expect(api.checkouts).toHaveLength(0);
  });

  it.each([undefined, 'merchant'] as const)(
    'keeps actual local apply/remove requests for %s cart capability',
    async (mode) => {
      storeDiscountMode = 'stripe_hosted';
      cartDiscountMode = mode;
      await Sellbase.cart.add('v1', 1);
      Sellbase.cart.open();
      await settle();
      const root = shadow('sellbase-cart-drawer');
      const code = root.querySelector<HTMLInputElement>('[name="code"]');
      expect(code).not.toBeNull();
      if (!code) throw new Error('Expected merchant discount input');
      code.value = ' local-code ';
      root
        .querySelector('form[data-form="discount"]')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      expect(discountCalls()).toHaveLength(1);
      expect(JSON.parse(String(discountCalls()[0]?.[1]?.body))).toEqual({ code: 'LOCAL-CODE' });
      const remove = root.querySelector<HTMLButtonElement>('[data-action="remove-code"]');
      expect(remove?.dataset.code).toBe('LOCAL-CODE');
      remove?.click();
      await settle();
      expect(
        api.fetchMock.mock.calls.filter(
          ([url, init]) => url.endsWith('/discounts/LOCAL-CODE') && init?.method === 'DELETE',
        ),
      ).toHaveLength(1);
    },
  );
});

describe('authoritative merchant delivery totals', () => {
  const setInput = (root: ShadowRoot, name: string, value: string) => {
    const input = root.querySelector<HTMLInputElement>(`[name="${name}"]`);
    if (!input) throw new Error('Expected merchant address input');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = (root: ShadowRoot) =>
    root
      .querySelector('form[data-form="checkout"]')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const totalText = (root: ShadowRoot) => root.querySelector('[data-total]')?.textContent;
  const rowValue = (root: ShadowRoot, label: string) =>
    [...root.querySelectorAll('dt')].find((item) => item.textContent === label)?.nextElementSibling
      ?.textContent;
  const fixedQuote = (overrides: Partial<NonNullable<ShippingRate['totals']>> = {}) => ({
    currency: 'MXN',
    subtotal_amount: 89000,
    discount_amount: 0,
    shipping_amount: 9900,
    tax_amount: 0,
    tax_mode: 'inclusive' as const,
    total_amount: 98900,
    ...overrides,
  });
  const openCheckout = async () => {
    vi.stubGlobal('location', {
      ...window.location,
      assign: vi.fn(),
      origin: 'https://tienda.test',
      pathname: '/checkout',
      search: '',
    });
    await Sellbase.cart.add('v1', 1);
    document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
    await settle();
    const root = shadow('sellbase-checkout');
    setInput(root, 'email', 'quote@test.dev');
    setInput(root, 'first_name', 'Test');
    setInput(root, 'line1', 'Test Street 1');
    setInput(root, 'city', 'Test City');
    setInput(root, 'state', 'Test State');
    setInput(root, 'postal_code', '12345');
    await settleQuote();
    return root;
  };

  it('displays the quoted exclusive tax and total without adding shipping to cart tax', async () => {
    cartTaxMode = 'exclusive';
    cartTaxAmount = 14240;
    cartTotalAmount = 103240;
    shippingTotals = fixedQuote({
      tax_mode: 'exclusive',
      tax_amount: 15824,
      total_amount: 114724,
    });
    const root = await openCheckout();
    expect(totalText(root)).toContain('1,147.24');
    expect(root.querySelector('[data-tax]')?.textContent).toContain('158.24');
    expect(totalText(root)).not.toContain('1,131.40');
    expect(rowValue(root, 'Envío')).toContain('99.00');
    submit(root);
    await settle();
    expect(api.checkouts[0]).toMatchObject({
      shipping_rate_id: 'manual:flat',
      shipping_address: { postal_code: '12345' },
    });
    expect(api.checkouts[0]).not.toHaveProperty('total_amount');
    expect(api.checkouts[0]).not.toHaveProperty('tax_amount');
  });

  it('displays a quoted free-shipping discount and its final total', async () => {
    shippingTotals = fixedQuote({ discount_amount: 9900, total_amount: 89000 });
    const root = await openCheckout();
    expect(rowValue(root, 'Descuento')).toContain('99.00');
    expect(rowValue(root, 'Envío')).toContain('99.00');
    expect(totalText(root)).toContain('890.00');
    expect(totalText(root)).not.toContain('989.00');
    submit(root);
    await settle();
    expect(api.checkouts).toHaveLength(1);
    expect(api.checkouts[0]).toMatchObject({ shipping_rate_id: 'manual:flat' });
  });

  it.each(['missing', 'wrong currency'] as const)(
    'defers final amounts for a %s quote instead of inventing a delivered total',
    async (kind) => {
      shippingTotals = kind === 'missing' ? null : fixedQuote({ currency: 'USD' });
      const root = await openCheckout();
      expect(totalText(root)).toBe('Se confirma al pagar');
      expect(root.querySelector('[data-tax]')?.textContent).toBe('Se confirma al pagar');
      expect(root.textContent).toContain(
        'Los impuestos y el total finales se confirman antes del pago.',
      );
      submit(root);
      await settle();
      expect(api.checkouts).toHaveLength(1);
      expect(api.checkouts[0]).not.toHaveProperty('total_amount');
    },
  );

  it('hides the earlier amount immediately after an address change and while its quote waits', async () => {
    const root = await openCheckout();
    expect(totalText(root)).toContain('989.00');
    let release = () => {};
    rateResponseWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    shippingRateAmount = 14900;
    shippingTotals = fixedQuote({ shipping_amount: 14900, total_amount: 103900 });
    try {
      setInput(root, 'postal_code', '54321');
      expect(totalText(root)).toBe('Actualizando…');
      expect((root.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(
        true,
      );
      submit(root);
      await settleQuote();
      expect(api.checkouts).toHaveLength(0);
      expect(totalText(root)).toBe('Actualizando…');
      release();
      await settle();
      expect(totalText(root)).toContain('1,039.00');
      expect((root.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(
        false,
      );
    } finally {
      release();
    }
  });

  it('cannot replace a newer quote with an older address response arriving late', async () => {
    const root = await openCheckout();
    let releaseOlder = () => {};
    rateResponseWait = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    shippingRateAmount = 14900;
    shippingTotals = fixedQuote({ shipping_amount: 14900, total_amount: 103900 });
    try {
      setInput(root, 'postal_code', '54321');
      await settleQuote();
      expect(totalText(root)).toBe('Actualizando…');
      rateResponseWait = null;
      shippingRateAmount = 19900;
      shippingTotals = fixedQuote({ shipping_amount: 19900, total_amount: 108900 });
      setInput(root, 'postal_code', '67890');
      await settleQuote();
      expect(totalText(root)).toContain('1,089.00');
      releaseOlder();
      await settle();
      expect(totalText(root)).toContain('1,089.00');
      expect((root.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(
        false,
      );
      submit(root);
      await settle();
      expect(api.checkouts[0]).toMatchObject({ shipping_address: { postal_code: '67890' } });
    } finally {
      releaseOlder();
    }
  });

  it('invalidates an earlier quote when cart quantities change and fetches the new total', async () => {
    const root = await openCheckout();
    expect(totalText(root)).toContain('989.00');
    shippingTotals = fixedQuote({ subtotal_amount: 178000, total_amount: 187900 });
    await Sellbase.cart.add('v1', 1);
    expect(totalText(root)).toBe('Actualizando…');
    await settle();
    expect(totalText(root)).toContain('1,879.00');
    expect(rowValue(root, 'Subtotal')).toContain('1,780.00');
  });
});

describe('<sellbase-checkout-return>', () => {
  it('shows the paid order and clears the cart', async () => {
    await Sellbase.cart.add('v1', 1);
    vi.stubGlobal('location', {
      ...window.location,
      search: '?sellbase_checkout=s1',
      origin: 'https://tienda.test',
    });
    document.body.insertAdjacentHTML(
      'beforeend',
      '<sellbase-checkout-return></sellbase-checkout-return>',
    );
    await settle();
    const root = shadow('sellbase-checkout-return');
    expect(root.textContent).toContain('¡Listo! Tu pago se confirmó.');
    expect(root.textContent).toContain('Pedido #1001');
    expect(Sellbase.cart.count()).toBe(0);
    expect(localStorage.getItem('sellbase_cart_token')).toBeNull();
  });
});

describe('configuration', () => {
  it('explains a missing URL', async () => {
    configure({ url: '' });
    document.body.insertAdjacentHTML(
      'beforeend',
      '<sellbase-product-grid></sellbase-product-grid>',
    );
    await settle();
    expect(shadow('sellbase-product-grid').querySelector('[role="alert"]')).not.toBeNull();
    configure({ url: 'https://p.test/functions/v1/sellbase-api', anonKey: 'anon' });
  });
});

describe('store settings and recovery links', () => {
  it('restores the cart from ?sellbase_cart= and cleans the URL', async () => {
    const token = 'recovered-token-xxxxxxxxxxxxxxxx';
    window.history.replaceState(null, '', `/tienda?sellbase_cart=${token}&utm=mail`);
    resetStore();
    document.body.innerHTML = '<sellbase-cart-button></sellbase-cart-button>';
    await settle();
    expect(localStorage.getItem('sellbase_cart_token')).toBe(token);
    expect(window.location.search).toBe('?utm=mail');
    window.history.replaceState(null, '', '/');
  });

  it('shows the consent the store requires and sends it with the checkout', async () => {
    requiredConsent = 'Confirmo que soy mayor de 18 años';
    resetStore();
    try {
      document.body.insertAdjacentHTML(
        'beforeend',
        '<sellbase-add-to-cart product="espadin"></sellbase-add-to-cart><sellbase-checkout></sellbase-checkout>',
      );
      await settle();
      (
        shadow('sellbase-add-to-cart').querySelector('[data-action="add"]') as HTMLButtonElement
      ).click();
      await settle();
      document.body.querySelector('sellbase-checkout')?.remove();
      document.body.insertAdjacentHTML('beforeend', '<sellbase-checkout></sellbase-checkout>');
      await settle();
      const root = shadow('sellbase-checkout');
      expect(root.textContent).toContain('mayor de 18');
      expect(root.querySelector('input[name="consent"]')?.hasAttribute('required')).toBe(true);
    } finally {
      requiredConsent = null;
    }
  });
});

describe('<sellbase-product>', () => {
  it('renders the product with its buy box, from an attribute or the URL', async () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<sellbase-product product="espadin"></sellbase-product>',
    );
    await settle();
    const el = document.querySelector('sellbase-product') as HTMLElement;
    expect(el.shadowRoot?.querySelector('h1')?.textContent).toBe('Espadín');
    expect(el.shadowRoot?.querySelector('slot[name="buy"]')).not.toBeNull();
    const buy = el.querySelector('sellbase-add-to-cart[slot="buy"]');
    expect(buy?.getAttribute('product')).toBe('espadin');
    await settle();
    expect(buy?.shadowRoot?.querySelector('.price')?.textContent).toContain('890');
    el.remove();

    window.history.replaceState(null, '', '/producto.html?p=playera');
    document.body.insertAdjacentHTML(
      'beforeend',
      '<sellbase-product slug-param="p"></sellbase-product>',
    );
    await settle();
    expect(
      document.querySelector('sellbase-product')?.shadowRoot?.querySelector('h1')?.textContent,
    ).toBe('Playera');
    expect(document.title).toBe('Playera');
    window.history.replaceState(null, '', '/');
  });
});
