-- Sellbase 0017_refund_reconciliation
-- Bind new refund operations before provider I/O, preserve notification/actor intent,
-- and wake the existing worker for uncertain outcomes. Legacy rows are not backfilled.
-- Deploy with the corresponding API and jobs source. Rolling back workers leaves
-- these claims pending; preserve their operation context and provider identities.

alter table sellbase.refunds
  add column reconciliation_version smallint,
  add column provider text,
  add column provider_account_id text,
  add column provider_mode text,
  add column provider_payment_id text,
  add column currency char(3),
  add column order_id uuid references sellbase.orders on delete cascade,
  add column notify_customer boolean,
  add column actor_type text,
  add column reconcile_attempts integer not null default 0
    check (reconcile_attempts >= 0),
  add column reconcile_locked_at timestamptz,
  add column reconcile_next_attempt_at timestamptz not null default now(),
  add column reconcile_checked_at timestamptz,
  add column reconcile_last_error text,
  add constraint refunds_reconciliation_context_complete check (
    (
      reconciliation_version is null
      and provider is null and provider_account_id is null and provider_mode is null
      and provider_payment_id is null and currency is null and order_id is null
      and notify_customer is null and actor_type is null
    ) or (
      reconciliation_version is not null and reconciliation_version = 1
      and provider is not null and length(provider) > 0
      and provider_account_id is not null and length(provider_account_id) > 0
      and provider_mode is not null and provider_mode in ('test', 'live')
      and provider_payment_id is not null and length(provider_payment_id) > 0
      and currency is not null and currency ~ '^[A-Z]{3}$'
      and order_id is not null and notify_customer is not null
      and actor_type is not null and actor_type in ('staff', 'token', 'system')
      and (
        (actor_type = 'system' and created_by is null)
        or (actor_type in ('staff', 'token') and created_by is not null)
      )
    )
  ),
  add constraint refunds_terminal_provider_bound check (
    reconciliation_version is null or status = 'pending'
    or (provider_refund_id is not null and length(provider_refund_id) > 0)
  );

create unique index refunds_provider_operation
  on sellbase.refunds (provider, provider_account_id, provider_mode, provider_refund_id)
  where reconciliation_version = 1 and provider_refund_id is not null;

create index refunds_reconciliation_due
  on sellbase.refunds (reconcile_next_attempt_at, created_at, id)
  where reconciliation_version = 1 and status = 'pending';

comment on column sellbase.refunds.reconciliation_version is
  'Versioned recovery context; NULL legacy rows must never be inferred or automatically reconciled.';
comment on column sellbase.refunds.provider_account_id is
  'Account verified by the same immutable adapter instance used for the original provider request; never a credential.';
comment on column sellbase.refunds.notify_customer is
  'Original refund notification intent, retained independently of HTTP response caches.';

create or replace function sellbase.invoke_jobs()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_key text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'sellbase_jobs_url';
  select decrypted_secret into v_key from vault.decrypted_secrets where name = 'sellbase_jobs_key';
  if v_url is null or v_key is null then
    return;
  end if;
  if not exists (select 1 from sellbase.events where processed_at is null and attempts < 8)
     and not exists (
       select 1 from sellbase.checkout_sessions
        where provider = 'stripe' and status = 'open' and expires_at < now()
          and provider_session_id is not null and provider_status in ('unknown', 'open')
     )
     and not exists (
       select 1 from sellbase.webhook_deliveries
        where status = 'pending' and next_attempt_at <= now()
     )
     and not exists (
       select 1 from sellbase.notification_outbox
        where (
          attempts < 8
          and (
            next_attempt_at <= now()
            or (attempts = 0 and next_attempt_at <= created_at)
          )
          and (locked_at is null or locked_at < now() - interval '5 minutes')
        ) or (
          attempts >= 8
          and locked_at < now() - interval '5 minutes'
        )
     )
     and not exists (
       select 1 from sellbase.refunds
        where reconciliation_version = 1 and status = 'pending'
          and (
            reconcile_next_attempt_at <= now()
            or (reconcile_attempts = 0 and reconcile_next_attempt_at <= created_at)
          )
          and (reconcile_locked_at is null
               or reconcile_locked_at < now() - interval '5 minutes')
     ) then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_key, 'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
end;
$$;

revoke execute on function sellbase.invoke_jobs() from public;
grant execute on function sellbase.invoke_jobs() to service_role;

insert into sellbase.schema_version (version, sellbase_version) values ('0017', '0.3.3');
