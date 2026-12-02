// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router } from '../src/router.js';
import { SetPassword } from '../src/shell.js';
import { texts } from '../src/texts.js';

type AuthResult = { error: { message: string } | null };
const state = vi.hoisted(() => ({
  updateUser: vi.fn(),
  setNeedsPassword: vi.fn(),
  store: vi.fn(),
}));

vi.mock('../src/context.js', async () => {
  const { texts: localized } = await import('../src/texts.js');
  return {
    useAdmin: () => ({
      config: {},
      t: localized.en,
      supabase: { auth: { updateUser: state.updateUser } },
      setNeedsPassword: state.setNeedsPassword,
      sellbase: { store: { get: state.store } },
    }),
  };
});

const clients: QueryClient[] = [];
function mount() {
  window.history.replaceState(null, '', '/admin/?fixture=1#type=recovery');
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(['sellbase-admin', 'public-store'], { name: 'Test store', logo_url: null });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <Router basePath="/admin" mode="path">
        <SetPassword />
      </Router>
    </QueryClientProvider>,
  );
}

function input() {
  return screen.getByLabelText<HTMLInputElement>(texts.en.login.newPassword, { exact: true });
}
function button() {
  return screen.getByRole<HTMLButtonElement>('button', { name: texts.en.login.savePassword });
}
function enterPassword(value = 'Synthetic-fixture-password') {
  fireEvent.change(input(), { target: { value } });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  state.updateUser.mockReset().mockResolvedValue({ error: null });
  state.setNeedsPassword.mockReset();
  state.store.mockReset().mockResolvedValue({ name: 'Test store', logo_url: null });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Unexpected network request');
    }),
  );
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Admin password setup', () => {
  it('completes a successful update and removes callback material from the URL', async () => {
    mount();
    enterPassword();
    fireEvent.click(button());
    await waitFor(() => expect(state.setNeedsPassword).toHaveBeenCalledExactlyOnceWith(false));
    expect(state.updateUser).toHaveBeenCalledExactlyOnceWith({
      password: 'Synthetic-fixture-password',
    });
    expect(window.location.pathname).toBe('/admin/');
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('');
    expect(button().disabled).toBe(false);
  });

  it('shows returned errors and permits retry without clearing recovery state', async () => {
    state.updateUser.mockResolvedValueOnce({
      error: { message: 'Synthetic expired recovery session' },
    });
    mount();
    enterPassword();
    fireEvent.click(button());
    await screen.findByText('Synthetic expired recovery session');
    expect(button().disabled).toBe(false);
    expect(state.setNeedsPassword).not.toHaveBeenCalled();
    fireEvent.click(button());
    await waitFor(() => expect(state.setNeedsPassword).toHaveBeenCalledExactlyOnceWith(false));
    expect(state.updateUser).toHaveBeenCalledTimes(2);
  });

  it.each([
    { reason: new Error('Synthetic connection failure'), message: 'Synthetic connection failure' },
    { reason: 'Synthetic rejection', message: texts.en.common.error },
  ])('recovers from a rejected update and allows retry: $message', async ({ reason, message }) => {
    state.updateUser.mockRejectedValueOnce(reason);
    mount();
    enterPassword();
    fireEvent.click(button());
    await screen.findByText(message);
    expect(button().disabled).toBe(false);
    expect(input().disabled).toBe(false);
    expect(state.setNeedsPassword).not.toHaveBeenCalled();
    fireEvent.click(button());
    await waitFor(() => expect(state.setNeedsPassword).toHaveBeenCalledExactlyOnceWith(false));
    expect(state.updateUser).toHaveBeenCalledTimes(2);
  });

  it('ignores duplicate submissions while one password update is pending', async () => {
    const pending = deferred<AuthResult>();
    state.updateUser.mockReturnValue(pending.promise);
    mount();
    enterPassword();
    const form = button().closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(state.updateUser).toHaveBeenCalledTimes(1);
    expect(button().disabled).toBe(true);
    expect(input().disabled).toBe(true);
    await act(async () => pending.resolve({ error: null }));
    expect(state.setNeedsPassword).toHaveBeenCalledExactlyOnceWith(false);
    expect(button().disabled).toBe(false);
    expect(input().disabled).toBe(false);
  });

  it.each(['', 'short'])(
    'rejects an invalid password in a synthetic submission: %j',
    (password) => {
      mount();
      enterPassword(password);
      fireEvent.submit(button().closest('form')!);
      expect(state.updateUser).not.toHaveBeenCalled();
      expect(state.setNeedsPassword).not.toHaveBeenCalled();
    },
  );

  it('honors native form validity before calling Auth', () => {
    mount();
    enterPassword();
    const form = button().closest('form')!;
    vi.spyOn(form, 'reportValidity').mockReturnValue(false);
    fireEvent.submit(form);
    expect(state.updateUser).not.toHaveBeenCalled();
  });
});
