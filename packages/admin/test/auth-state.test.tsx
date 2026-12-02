// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminProvider, useAdmin } from '../src/context.js';

type SessionResult = { data: { session: Session | null }; error: Error | null };
const state = vi.hoisted(() => ({
  createClient: vi.fn(),
  createSellbase: vi.fn(),
  getSession: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  listener: null as ((event: AuthChangeEvent, session: Session | null) => void) | null,
}));

vi.mock('@supabase/supabase-js', () => ({ createClient: state.createClient }));
vi.mock('@sellbase/sdk', () => ({ createSellbase: state.createSellbase }));

// Synthetic values only. The SDK clients are mocked and no request is permitted.
const session: Session = {
  access_token: 'synthetic-access',
  refresh_token: 'synthetic-refresh',
  token_type: 'bearer',
  expires_in: 3600,
  user: {
    id: 'fixture-user',
    aud: 'authenticated',
    app_metadata: {},
    user_metadata: {},
    created_at: '2026-01-01T00:00:00Z',
  },
};
const config = {
  supabaseUrl: 'https://auth.example.test',
  supabaseAnonKey: 'public-fixture-key',
  locale: 'en' as const,
};

function result(next: Session | null, error: Error | null = null): SessionResult {
  return { data: { session: next }, error };
}

function callbackHash(type: string) {
  return `#access_token=synthetic-access&refresh_token=synthetic-refresh&type=${type}`;
}

function Probe() {
  const { session: current, sessionReady, needsPassword } = useAdmin();
  return (
    <output data-testid="auth-state">
      {JSON.stringify({ ready: sessionReady, user: current?.user.id ?? null, needsPassword })}
    </output>
  );
}

function mount(hash = '') {
  window.history.replaceState(null, '', `/admin/${hash}`);
  return render(
    <AdminProvider config={config}>
      <Probe />
    </AdminProvider>,
  );
}

function snapshot() {
  return JSON.parse(screen.getByTestId('auth-state').textContent ?? '{}') as {
    ready: boolean;
    user: string | null;
    needsPassword: boolean;
  };
}

function emit(event: AuthChangeEvent, next: Session | null) {
  expect(state.listener).not.toBeNull();
  act(() => state.listener?.(event, next));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/');
  state.listener = null;
  state.getSession.mockReset().mockResolvedValue(result(null));
  state.unsubscribe.mockReset();
  state.subscribe.mockReset().mockImplementation((listener) => {
    state.listener = listener;
    return { data: { subscription: { unsubscribe: state.unsubscribe } } };
  });
  state.createClient.mockReset().mockImplementation(() => ({
    auth: { getSession: state.getSession, onAuthStateChange: state.subscribe },
  }));
  state.createSellbase.mockReset().mockReturnValue({});
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Unexpected network request');
    }),
  );
});

afterEach(() => {
  cleanup();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Admin authentication state', () => {
  it('allows ordinary sign-in after an initial missing session', async () => {
    mount();
    await waitFor(() =>
      expect(snapshot()).toEqual({ ready: true, user: null, needsPassword: false }),
    );
    emit('SIGNED_IN', session);
    expect(snapshot()).toEqual({ ready: true, user: session.user.id, needsPassword: false });
  });

  it.each(['invite', 'recovery'])('preserves a successful %s callback', async (type) => {
    state.getSession.mockResolvedValue(result(session));
    mount(callbackHash(type));
    await waitFor(() =>
      expect(snapshot()).toEqual({ ready: true, user: session.user.id, needsPassword: true }),
    );
  });

  it.each(['invite', 'recovery'])(
    'clears a %s hint when no session was established',
    async (type) => {
      mount(callbackHash(type));
      await waitFor(() =>
        expect(snapshot()).toEqual({ ready: true, user: null, needsPassword: false }),
      );
      emit('SIGNED_IN', session);
      expect(snapshot().needsPassword).toBe(false);
    },
  );

  it.each([
    '#type=recovery&error=access_denied&error_code=otp_expired',
    `${callbackHash('invite')}&error_description=Expired`,
    callbackHash('recovery-extra'),
    '#access_token=synthetic-access&refresh_token=synthetic-refresh&not_type=invite',
    '#type=recovery',
  ])('does not turn an invalid callback fragment into password setup: %s', async (hash) => {
    state.getSession.mockResolvedValue(result(session));
    mount(hash);
    await waitFor(() =>
      expect(snapshot()).toEqual({ ready: true, user: session.user.id, needsPassword: false }),
    );
  });

  it('captures the invite hint before client construction consumes the fragment', async () => {
    state.getSession.mockResolvedValue(result(session));
    state.createClient.mockImplementation(() => {
      window.history.replaceState(null, '', '/admin/');
      return { auth: { getSession: state.getSession, onAuthStateChange: state.subscribe } };
    });
    mount(callbackHash('invite'));
    await waitFor(() => expect(snapshot().ready).toBe(true));
    expect(snapshot().needsPassword).toBe(true);
  });

  it.each(['SIGNED_OUT', 'TOKEN_REFRESHED'] as const)(
    'clears recovery, token and cached data on a null %s session',
    async (event) => {
      const clear = vi.spyOn(QueryClient.prototype, 'clear');
      state.getSession.mockResolvedValue(result(session));
      mount();
      await waitFor(() => expect(snapshot().ready).toBe(true));
      emit('PASSWORD_RECOVERY', session);
      expect(snapshot().needsPassword).toBe(true);
      const token = state.createSellbase.mock.calls[0]?.[0]?.token as () => string | null;
      expect(token()).toBe(session.access_token);
      emit(event, null);
      expect(snapshot()).toEqual({ ready: true, user: null, needsPassword: false });
      expect(token()).toBeNull();
      expect(clear).toHaveBeenCalledTimes(1);
      emit('SIGNED_IN', session);
      expect(snapshot().needsPassword).toBe(false);
    },
  );

  it('recovers from a rejected initial session read and accepts a later sign-in', async () => {
    state.getSession.mockRejectedValueOnce(new Error('Synthetic storage failure'));
    mount(callbackHash('recovery'));
    await waitFor(() =>
      expect(snapshot()).toEqual({ ready: true, user: null, needsPassword: false }),
    );
    emit('SIGNED_IN', session);
    expect(snapshot()).toEqual({ ready: true, user: session.user.id, needsPassword: false });
  });

  it('treats an initial Auth error as unauthenticated', async () => {
    state.getSession.mockResolvedValueOnce(result(null, new Error('Synthetic expired session')));
    mount(callbackHash('invite'));
    await waitFor(() =>
      expect(snapshot()).toEqual({ ready: true, user: null, needsPassword: false }),
    );
  });

  it('renders a confirmed recovery event without waiting for the initial read', async () => {
    const pending = deferred<SessionResult>();
    state.getSession.mockReturnValueOnce(pending.promise);
    mount();
    emit('PASSWORD_RECOVERY', session);
    expect(snapshot()).toEqual({ ready: true, user: session.user.id, needsPassword: true });
    await act(async () => pending.resolve(result(null)));
    expect(snapshot()).toEqual({ ready: true, user: session.user.id, needsPassword: true });
  });

  it('does not restore a stale initial session after sign-out', async () => {
    const pending = deferred<SessionResult>();
    state.getSession.mockReturnValueOnce(pending.promise);
    mount();
    emit('SIGNED_OUT', null);
    await act(async () => pending.resolve(result(session)));
    expect(snapshot()).toEqual({ ready: true, user: null, needsPassword: false });
  });

  it('unsubscribes when the provider unmounts', async () => {
    const view = mount();
    await waitFor(() => expect(snapshot().ready).toBe(true));
    view.unmount();
    expect(state.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
