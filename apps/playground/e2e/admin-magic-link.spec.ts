import { expect, test } from '@playwright/test';

const cases = [
  { name: 'root without trailing slash', entry: '/admin', landing: 'http://localhost:3100/admin/' },
  {
    name: 'nested path with query and fragment',
    entry: '/admin/products?status=draft#details',
    landing: 'http://localhost:3100/admin/',
  },
  {
    name: 'static hash route',
    entry: 'http://localhost:3200/admin/#/products?status=draft',
    landing: 'http://localhost:3200/admin/',
  },
];

const flows = [
  {
    name: 'magic link',
    endpoint: '/auth/v1/otp',
    button: 'Enviarme un link de acceso',
    message: 'Revisa tu correo: te enviamos un link para entrar.',
    body: { email: 'owner@example.test', create_user: false },
  },
  {
    name: 'password reset',
    endpoint: '/auth/v1/recover',
    button: 'Restablecer mi contraseña',
    message:
      'Si existe una cuenta con este correo, recibirás un enlace para restablecer tu contraseña.',
    body: { email: 'owner@example.test' },
  },
];

for (const { name, entry, landing } of cases) {
  for (const flow of flows) {
    test(`${flow.name} uses the admin landing URL from ${name}`, async ({ page }) => {
      // These regressions need public client configuration, not a real user or SMTP.
      const headers = {
        'access-control-allow-origin': new URL(landing).origin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers':
          'authorization, apikey, content-type, x-client-info, x-supabase-api-version',
      };
      await page.route('**/functions/v1/sellbase-api/v1/storefront/store', (route) =>
        route.fulfill({ headers, json: { name: 'Test store', logo_url: null } }),
      );
      await page.route('**/auth/v1/**', (route) => {
        const request = route.request();
        if (
          request.method() === 'OPTIONS' ||
          (request.method() === 'POST' && new URL(request.url()).pathname === flow.endpoint)
        ) {
          return route.fulfill({ headers, json: {} });
        }
        return route.abort();
      });
      await page.goto(entry);
      await page.getByLabel('Correo', { exact: true }).fill('owner@example.test');
      const requestPromise = page.waitForRequest(
        (request) =>
          new URL(request.url()).pathname === flow.endpoint && request.method() === 'POST',
      );
      await page.getByRole('button', { name: flow.button, exact: true }).click();
      const request = await requestPromise;
      expect(new URL(request.url()).searchParams.get('redirect_to')).toBe(landing);
      expect(request.postDataJSON()).toMatchObject(flow.body);
      await expect(page.getByText(flow.message)).toBeVisible();
    });
  }
}
