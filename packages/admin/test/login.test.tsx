// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router } from '../src/router.js';
import { Login } from '../src/shell.js';
import { texts } from '../src/texts.js';

const actions = ['password', 'magicLink', 'resetPassword'] as const;
type LoginAction = (typeof actions)[number];
type AuthResult = { error: { message: string } | null };

const state = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'es',
  password: vi.fn(),
  magicLink: vi.fn(),
  resetPassword: vi.fn(),
  store: vi.fn(),
}));

vi.mock('../src/context.js', async () => {
  const { texts: localized } = await import('../src/texts.js');
  return {
    useAdmin: () => ({
      config: {},
      t: localized[state.locale],
      supabase: {
        auth: {
          signInWithPassword: state.password,
          signInWithOtp: state.magicLink,
          resetPasswordForEmail: state.resetPassword,
        },
      },
      sellbase: { store: { get: state.store } },
    }),
  };
});

const clients: QueryClient[] = [];

function mount(entry = '/admin', basePath = '/admin', mode: 'path' | 'hash' = 'path') {
  window.history.replaceState(null, '', entry);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(['sellbase-admin', 'public-store'], {
    name: 'Test store',
    logo_url: null,
  });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <Router basePath={basePath} mode={mode}>
        <Login />
      </Router>
    </QueryClientProvider>,
  );
}

function button(action: LoginAction) {
  const key = action === 'password' ? 'signIn' : action;
  return screen.getByRole<HTMLButtonElement>('button', {
    name: texts[state.locale].login[key],
  });
}

function input(field: 'email' | 'password') {
  return screen.getByLabelText<HTMLInputElement>(texts[state.locale].login[field], {
    exact: true,
  });
}

function enterEmail(value = 'owner@example.test') {
  fireEvent.change(input('email'), { target: { value } });
}

function enterPassword(value = 'Fixture-password-123') {
  fireEvent.change(input('password'), { target: { value } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  state.locale = 'en';
  for (const action of actions) state[action].mockReset().mockResolvedValue({ error: null });
  state.store.mockReset().mockResolvedValue({ name: 'Test store', logo_url: null });
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
});

describe('Admin login password-reset requests', () => {
  it.each([
    {
      name: 'root without trailing slash',
      entry: '/admin',
      basePath: '/admin',
      mode: 'path' as const,
      landing: '/admin/',
    },
    {
      name: 'nested path with query and fragment',
      entry: '/admin/products?status=draft#details',
      basePath: '/admin',
      mode: 'path' as const,
      landing: '/admin/',
    },
    {
      name: 'nested custom mount',
      entry: '/control/shop/admin/orders/123?tab=history#notes',
      basePath: '/control/shop/admin',
      mode: 'path' as const,
      landing: '/control/shop/admin/',
    },
    {
      name: 'root mount',
      entry: '/products?status=draft#details',
      basePath: '/',
      mode: 'path' as const,
      landing: '/',
    },
    {
      name: 'static hash document',
      entry: '/panel/index.html?campaign=1#/products?status=draft',
      basePath: '/panel',
      mode: 'hash' as const,
      landing: '/panel/index.html',
    },
  ])('uses the canonical landing URL from $name without a password', async (route) => {
    mount(route.entry, route.basePath, route.mode);
    enterEmail();
    expect(input('password').value).toBe('');
    fireEvent.click(button('resetPassword'));

    await screen.findByText(texts.en.login.resetPasswordSent);
    expect(state.resetPassword).toHaveBeenCalledExactlyOnceWith('owner@example.test', {
      redirectTo: window.location.origin + route.landing,
    });
    expect(state.password).not.toHaveBeenCalled();
    expect(state.magicLink).not.toHaveBeenCalled();
  });

  it.each(['', 'not-an-email'])('rejects the invalid email %j for every action', (email) => {
    mount();
    enterEmail(email);
    enterPassword();
    expect(input('email').checkValidity()).toBe(false);
    expect(button('resetPassword').disabled).toBe(email === '');
    fireEvent.click(button('resetPassword'));
    fireEvent.click(button('magicLink'));
    // A synthetic submit bypasses browser validation: the handler must also validate.
    fireEvent.submit(button('password').closest('form')!);
    for (const action of actions) expect(state[action]).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('does not submit a blank password through a synthetic form submission', () => {
    mount();
    enterEmail();
    fireEvent.submit(button('password').closest('form')!);
    expect(state.password).not.toHaveBeenCalled();
    expect(button('password').disabled).toBe(true);
    expect(button('resetPassword').disabled).toBe(false);
  });

  it('keeps the password sign-in request intact', async () => {
    mount();
    enterEmail();
    enterPassword();
    fireEvent.click(button('password'));

    await waitFor(() => expect(button('password').disabled).toBe(false));
    expect(state.password).toHaveBeenCalledExactlyOnceWith({
      email: 'owner@example.test',
      password: 'Fixture-password-123',
    });
    expect(state.magicLink).not.toHaveBeenCalled();
    expect(state.resetPassword).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps magic-link redirects and the existing no-signup option', async () => {
    mount('/admin/products?status=draft#details');
    enterEmail();
    fireEvent.click(button('magicLink'));

    await screen.findByText(texts.en.login.magicLinkSent);
    expect(state.magicLink).toHaveBeenCalledExactlyOnceWith({
      email: 'owner@example.test',
      options: {
        emailRedirectTo: window.location.origin + '/admin/',
        shouldCreateUser: false,
      },
    });
    expect(state.password).not.toHaveBeenCalled();
    expect(state.resetPassword).not.toHaveBeenCalled();
    expect(screen.queryByText(texts.en.login.resetPasswordSent)).toBeNull();
  });

  it.each([
    {
      locale: 'en' as const,
      label: 'Reset my password',
      message: 'If an account exists for this email, you’ll receive a password reset link.',
    },
    {
      locale: 'es' as const,
      label: 'Restablecer mi contraseña',
      message:
        'Si existe una cuenta con este correo, recibirás un enlace para restablecer tu contraseña.',
    },
  ])('shows a conditional acknowledgement in $locale', async ({ locale, label, message }) => {
    state.locale = locale;
    mount();
    enterEmail();
    fireEvent.click(screen.getByRole('button', { name: label }));

    await screen.findByText(message);
    expect(screen.queryByText(texts[locale].login.magicLinkSent)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows returned errors, clears them on retry, and releases pending state', async () => {
    const retry = deferred<AuthResult>();
    state.resetPassword.mockResolvedValueOnce({ error: { message: 'Request rate limited' } });
    state.resetPassword.mockReturnValueOnce(retry.promise);
    mount();
    enterEmail();
    enterPassword();
    fireEvent.click(button('resetPassword'));

    expect((await screen.findByRole('alert')).textContent).toContain('Request rate limited');
    expect(screen.queryByRole('status')).toBeNull();
    for (const action of actions) expect(button(action).disabled).toBe(false);
    fireEvent.click(button('resetPassword'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();

    await act(async () => retry.resolve({ error: null }));
    await screen.findByText(texts.en.login.resetPasswordSent);
    expect(state.resetPassword).toHaveBeenCalledTimes(2);
    expect(button('resetPassword').disabled).toBe(false);
  });

  it.each([
    { name: 'an Error', reason: new Error('Network unavailable'), message: 'Network unavailable' },
    { name: 'an unknown rejection', reason: 'offline', message: texts.en.common.error },
  ])('recovers from $name', async ({ reason, message }) => {
    state.resetPassword.mockRejectedValueOnce(reason);
    mount();
    enterEmail();
    enterPassword();
    fireEvent.click(button('resetPassword'));

    expect((await screen.findByRole('alert')).textContent).toContain(message);
    expect(screen.queryByRole('status')).toBeNull();
    for (const action of actions) expect(button(action).disabled).toBe(false);
    expect(input('email').disabled).toBe(false);
    expect(input('password').disabled).toBe(false);
    fireEvent.click(button('resetPassword'));
    await screen.findByText(texts.en.login.resetPasswordSent);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(actions)('blocks duplicate and competing actions while %s is pending', async (action) => {
    const pending = deferred<AuthResult>();
    state[action].mockReturnValueOnce(pending.promise);
    mount();
    enterEmail();
    enterPassword();
    const form = button('password').closest('form')!;

    act(() => {
      fireEvent.click(button(action));
      fireEvent.click(button(action));
      fireEvent.click(button('magicLink'));
      fireEvent.click(button('resetPassword'));
      fireEvent.submit(form);
    });

    for (const candidate of actions) {
      expect(state[candidate]).toHaveBeenCalledTimes(candidate === action ? 1 : 0);
      expect(button(candidate).disabled).toBe(true);
      expect(button(candidate).getAttribute('aria-busy')).toBe(
        candidate === action ? 'true' : null,
      );
    }
    expect(input('email').disabled).toBe(true);
    expect(input('password').disabled).toBe(true);

    await act(async () => pending.resolve({ error: null }));
    for (const candidate of actions) expect(button(candidate).disabled).toBe(false);
    expect(input('email').disabled).toBe(false);
    expect(input('password').disabled).toBe(false);
  });

  it.each([
    { first: 'magicLink' as const, next: 'resetPassword' as const },
    { first: 'resetPassword' as const, next: 'magicLink' as const },
    { first: 'resetPassword' as const, next: 'password' as const },
    { first: 'resetPassword' as const, next: 'resetPassword' as const },
  ])('clears $first success before a failed $next attempt', async ({ first, next }) => {
    mount();
    enterEmail();
    enterPassword();
    fireEvent.click(button(first));
    await screen.findByText(
      first === 'magicLink' ? texts.en.login.magicLinkSent : texts.en.login.resetPasswordSent,
    );
    const pending = deferred<AuthResult>();
    state[next].mockReturnValueOnce(pending.promise);
    fireEvent.click(button(next));
    expect(screen.queryByRole('status')).toBeNull();

    await act(async () => pending.resolve({ error: { message: 'Request failed' } }));
    expect((await screen.findByRole('alert')).textContent).toContain('Request failed');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each(['email', 'password'] as const)('clears reset success when %s changes', async (field) => {
    mount();
    enterEmail();
    enterPassword();
    fireEvent.click(button('resetPassword'));
    await screen.findByText(texts.en.login.resetPasswordSent);

    fireEvent.change(input(field), {
      target: { value: field === 'email' ? 'other@example.test' : 'Another-fixture-password' },
    });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
