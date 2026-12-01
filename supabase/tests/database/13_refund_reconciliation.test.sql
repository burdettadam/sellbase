begin;
create extension if not exists pgtap with schema extensions;
select plan(20);

select ok(
  exists (select 1 from sellbase.schema_version where version = '0017'),
  'schema version records refund reconciliation'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'sellbase.refunds'::regclass),
  'refund recovery bindings retain RLS'
);

insert into sellbase.stores (id, name, slug, default_currency, country) values
  ('10000000-0000-4000-8000-000000001017', 'Refund recovery test', 'refund-recovery-test', 'USD', 'US');
insert into sellbase.orders
  (id, store_id, number, email, currency, subtotal_amount, total_amount, amount_paid, payment_status) values
  ('20000000-0000-4000-8000-000000001017', '10000000-0000-4000-8000-000000001017',
   1017, 'buyer@example.test', 'USD', 10000, 10000, 10000, 'paid');
insert into sellbase.payments
  (id, store_id, order_id, provider, provider_payment_id, kind, amount, currency, status) values
  ('30000000-0000-4000-8000-000000001017', '10000000-0000-4000-8000-000000001017',
   '20000000-0000-4000-8000-000000001017', 'stripe', 'pi_refundschema0017', 'charge', 10000, 'USD', 'succeeded');

select lives_ok($$
  insert into sellbase.refunds (id, store_id, payment_id, amount, reason) values
    ('50000000-0000-4000-8000-000000001017', '10000000-0000-4000-8000-000000001017',
     '30000000-0000-4000-8000-000000001017', 100, 'Legacy unresolved refund')
$$, 'legacy unbound refunds remain valid without invented recovery context');

select lives_ok($$
  insert into sellbase.refunds (
    id, store_id, payment_id, amount, reason, reconciliation_version,
    provider, provider_account_id, provider_mode, provider_payment_id,
    currency, order_id, notify_customer, actor_type
  ) values (
    '40000000-0000-4000-8000-000000001017', '10000000-0000-4000-8000-000000001017',
    '30000000-0000-4000-8000-000000001017', 100, 'Bound operation', 1,
    'stripe', 'acct_refundschema0017', 'test', 'pi_refundschema0017', 'USD',
    '20000000-0000-4000-8000-000000001017', false, 'system'
  )
$$, 'a complete version-one operation may be pending without a provider refund ID');

select throws_ok($$
  update sellbase.refunds set provider_account_id = null
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'a bound operation requires an account snapshot');
select throws_ok($$
  update sellbase.refunds set notify_customer = null
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'a bound operation preserves an explicit notification choice');
select throws_ok($$
  update sellbase.refunds set reconciliation_version = null
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'populated recovery context cannot become a legacy operation');
select throws_ok($$
  update sellbase.refunds set reconciliation_version = 2
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'an unknown recovery version is rejected');
select throws_ok($$
  update sellbase.refunds set provider_mode = 'sandbox'
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'provider mode must be exactly test or live');
select throws_ok($$
  update sellbase.refunds set actor_type = 'staff'
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'a staff actor requires its original actor ID');
select throws_ok($$
  update sellbase.refunds set created_by = 'unexpected-actor'
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'a system actor cannot invent a staff or token ID');
select throws_ok($$
  update sellbase.refunds set reconcile_attempts = -1
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'attempt ownership cannot use a negative generation');
select throws_ok($$
  update sellbase.refunds set status = 'succeeded'
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'a succeeded bound refund requires a provider refund ID');
select throws_ok($$
  update sellbase.refunds set status = 'failed'
   where id = '40000000-0000-4000-8000-000000001017'
$$, '23514', null, 'a failed bound refund requires a confirmed provider refund ID');
select lives_ok($$
  update sellbase.refunds set status = 'succeeded', provider_refund_id = 're_refundschema0017'
   where id = '40000000-0000-4000-8000-000000001017'
$$, 'a confirmed provider outcome may become terminal');

select throws_ok($$
  insert into sellbase.refunds (
    store_id, payment_id, amount, reason, status, reconciliation_version,
    provider, provider_account_id, provider_mode, provider_payment_id,
    currency, order_id, notify_customer, actor_type, provider_refund_id
  ) select store_id, payment_id, amount, 'Duplicate provider outcome', status,
      reconciliation_version, provider, provider_account_id, provider_mode,
      provider_payment_id, currency, order_id, notify_customer, actor_type,
      provider_refund_id
    from sellbase.refunds where id = '40000000-0000-4000-8000-000000001017'
$$, '23505', null, 'one provider account/mode/refund ID cannot settle two bound operations');
select throws_ok($$
  update sellbase.refunds set provider = 'stripe'
   where id = '50000000-0000-4000-8000-000000001017'
$$, '23514', null, 'legacy context cannot be partially backfilled');

set local role anon;
select throws_ok('select provider_account_id from sellbase.refunds', '42501', null,
  'anonymous users cannot read recovery account bindings');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-00000000dead"}', true);
select is_empty('select provider_account_id from sellbase.refunds',
  'non-staff users cannot read recovery bindings');
select throws_ok($$
  insert into sellbase.refunds (store_id, payment_id, amount, reason) values
    ('10000000-0000-4000-8000-000000001017', '30000000-0000-4000-8000-000000001017', 100, 'Unauthorized')
$$, '42501', null, 'authenticated users cannot create refund claims directly');
reset role;

select * from finish();
rollback;
