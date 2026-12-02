import { createSellbase, type Sellbase } from '@sellbase/sdk';
import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { resolveTexts, type AdminConfig } from './config.js';
import type { Texts } from './texts.js';

interface AdminContextValue {
  config: AdminConfig;
  t: Texts;
  supabase: SupabaseClient;
  session: Session | null;
  sessionReady: boolean;
  /** Arrived from an invitation or password reset link: ask for a password first. */
  needsPassword: boolean;
  setNeedsPassword: (v: boolean) => void;
  sellbase: Sellbase;
  currency: string;
  setCurrency: (c: string) => void;
}

const AdminContext = createContext<AdminContextValue | null>(null);

export function AdminProvider({ config, children }: { config: AdminConfig; children: ReactNode }) {
  // Capture the implicit-flow hint before the client can consume the URL.
  // The session still comes from Supabase; a type or error fragment alone is not a reset.
  const [needsPassword, setNeedsPassword] = useState(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.hash.slice(1));
    const type = params.get('type');
    return (
      (type === 'invite' || type === 'recovery') &&
      !['error', 'error_code', 'error_description'].some((key) => params.has(key)) &&
      Boolean(params.get('access_token') && params.get('refresh_token'))
    );
  });
  const supabase = useMemo(
    () =>
      createClient(config.supabaseUrl, config.supabaseAnonKey, {
        auth: { persistSession: true, storageKey: 'sellbase-admin-auth' },
      }),
    [config.supabaseUrl, config.supabaseAnonKey],
  );
  const [session, setSession] = useState<Session | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [currency, setCurrency] = useState('MXN');
  const sessionRef = useRef<Session | null>(null);
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 10_000 } } }),
  );

  useEffect(() => {
    let active = true;
    let authEventObserved = false;
    const applySession = (next: Session | null) => {
      if (!active) return;
      sessionRef.current = next;
      setSession(next);
      setSessionReady(true);
      if (!next) {
        setNeedsPassword(false);
        queryClient.clear();
      }
    };
    const { data } = supabase.auth.onAuthStateChange((event, next) => {
      if (!active) return;
      authEventObserved = true;
      if (event === 'PASSWORD_RECOVERY' && next) setNeedsPassword(true);
      applySession(event === 'SIGNED_OUT' ? null : next);
    });
    // A newer auth event wins over an older initial read, including sign-out.
    void supabase.auth.getSession().then(
      ({ data: initial, error }) => {
        if (!authEventObserved) applySession(error ? null : initial.session);
      },
      () => {
        if (!authEventObserved) applySession(null);
      },
    );
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, [supabase, queryClient]);

  // Every admin write goes through the API with the staff session (ADR 0004).
  const sellbase = useMemo(
    () =>
      createSellbase({
        url: config.apiUrl ?? `${config.supabaseUrl.replace(/\/+$/, '')}/functions/v1/sellbase-api`,
        anonKey: config.supabaseAnonKey,
        token: () => sessionRef.current?.access_token ?? null,
      }),
    [config.apiUrl, config.supabaseUrl, config.supabaseAnonKey],
  );

  const t = useMemo(() => resolveTexts(config), [config]);
  const value = {
    config,
    t,
    supabase,
    session,
    sessionReady,
    needsPassword,
    setNeedsPassword,
    sellbase,
    currency,
    setCurrency,
  };
  return (
    <QueryClientProvider client={queryClient}>
      <AdminContext.Provider value={value}>{children}</AdminContext.Provider>
    </QueryClientProvider>
  );
}

export function useAdmin() {
  const ctx = useContext(AdminContext);
  if (!ctx) throw new Error('useAdmin outside <SellbaseAdmin>');
  return ctx;
}
