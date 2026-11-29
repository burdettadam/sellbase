-- Sellbase 0012_durable_notification_outbox
-- Queue rendered notification payloads transactionally, then deliver outside the
-- business transaction. A provider timeout or worker crash must not roll back the
-- order, inventory, digital-grant, or booking effects that created the notification.
--
-- The payload contains recipient data and may contain download links or calendar
-- attachments. Keep it service-role-only; the admin-visible notifications table stores
-- delivery metadata, not message bodies.
--
-- Rollback: stop the jobs function and drain/reconcile pending notification_outbox rows
-- before dropping this table. Dropping it discards queued messages.

create table sellbase.notification_outbox (
  notification_id uuid primary key references sellbase.notifications on delete cascade,
  store_id uuid not null references sellbase.stores on delete cascade,
  order_id uuid references sellbase.orders on delete set null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  attempts int not null default 0 check (attempts between 0 and 8),
  next_attempt_at timestamptz not null default now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index notification_outbox_due
  on sellbase.notification_outbox (next_attempt_at, created_at)
  where attempts < 8;

alter table sellbase.notification_outbox enable row level security;
revoke all on sellbase.notification_outbox from public, anon, authenticated;
grant all on sellbase.notification_outbox to service_role;

create trigger set_updated_at before update on sellbase.notification_outbox
  for each row execute function sellbase.set_updated_at();

comment on table sellbase.notification_outbox is
  'Private durable queue of rendered provider messages. Service-role-only because payloads may contain customer PII, download tokens and attachments.';

insert into sellbase.schema_version (version, sellbase_version) values ('0012', '0.3.0');
