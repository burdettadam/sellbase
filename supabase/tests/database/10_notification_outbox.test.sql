begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

select has_table('sellbase', 'notification_outbox', 'durable notification queue exists');
select ok(
  (select relrowsecurity from pg_class where oid = 'sellbase.notification_outbox'::regclass),
  'notification payload queue has RLS enabled'
);
select is_empty(
  $$ select policyname from pg_policies
      where schemaname = 'sellbase' and tablename = 'notification_outbox' $$,
  'no user-facing RLS policy exposes queued message payloads'
);
select ok(
  not has_table_privilege('anon', 'sellbase.notification_outbox', 'select'),
  'anonymous users cannot read queued messages'
);
select ok(
  not has_table_privilege('authenticated', 'sellbase.notification_outbox', 'select'),
  'authenticated staff cannot read queued message bodies or download tokens'
);
select ok(
  has_table_privilege('service_role', 'sellbase.notification_outbox', 'ALL'),
  'service role can manage queued messages'
);
select ok(
  exists (select 1 from sellbase.schema_version where version = '0012'),
  'schema version records durable notification outbox migration'
);

select ok(
  position('notification_outbox' in pg_get_functiondef('sellbase.invoke_jobs()'::regprocedure)) > 0,
  'scheduled job wake-up includes due and abandoned notification outbox rows'
);

select * from finish();
rollback;
