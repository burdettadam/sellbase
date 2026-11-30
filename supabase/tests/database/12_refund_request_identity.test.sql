begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

select has_column('sellbase', 'refunds', 'request_key_hash', 'refunds retain request identity');
select has_column('sellbase', 'refunds', 'request_body_hash', 'refunds retain the original body hash');
select ok(
  (select relrowsecurity from pg_class where oid = 'sellbase.refunds'::regclass),
  'refund bindings retain refund RLS'
);
select ok(
  exists(select 1 from sellbase.schema_version where version = '0016'),
  'schema version records durable refund request binding'
);

insert into sellbase.stores (id, name, slug, default_currency, country) values
  ('10000000-0000-4000-8000-000000001016', 'Refund request test', 'refund-request-test', 'USD', 'US');
insert into sellbase.orders
  (id, store_id, number, email, currency, subtotal_amount, total_amount) values
  ('20000000-0000-4000-8000-000000001016', '10000000-0000-4000-8000-000000001016',
   1001, 'buyer@example.test', 'USD', 10000, 10000);
insert into sellbase.payments
  (id, store_id, order_id, provider, provider_payment_id, kind, amount, currency, status) values
  ('30000000-0000-4000-8000-000000001016', '10000000-0000-4000-8000-000000001016',
   '20000000-0000-4000-8000-000000001016', 'stripe', 'pi_refund_constraint', 'charge', 10000, 'USD', 'succeeded');

select lives_ok($$
  insert into sellbase.refunds (store_id, payment_id, amount, reason) values
    ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016', 100, 'Legacy one'),
    ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016', 100, 'Legacy two')
$$, 'legacy and unkeyed refunds may retain null bindings');

select lives_ok($$
  insert into sellbase.refunds
    (store_id, payment_id, amount, reason, request_key_hash, request_body_hash) values
    ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016',
     100, 'Bound refund', repeat('a', 64), repeat('b', 64))
$$, 'a refund accepts a complete hashed request binding');

select throws_ok($$
  insert into sellbase.refunds
    (store_id, payment_id, amount, reason, request_key_hash, request_body_hash) values
    ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016',
     100, 'Duplicate request', repeat('a', 64), repeat('c', 64))
$$, '23505', null, 'one request identity cannot bind two refund claims');

select throws_ok($$
  insert into sellbase.refunds
    (store_id, payment_id, amount, reason, request_key_hash) values
    ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016',
     100, 'Missing body hash', repeat('c', 64))
$$, '23514', null, 'a key hash requires a body hash');

select throws_ok($$
  insert into sellbase.refunds
    (store_id, payment_id, amount, reason, request_body_hash) values
    ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016',
     100, 'Missing key hash', repeat('c', 64))
$$, '23514', null, 'a body hash requires a key hash');

select throws_ok($$
  insert into sellbase.refunds
    (store_id, payment_id, amount, reason, request_key_hash, request_body_hash) values
    ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016',
     100, 'Invalid key hash', 'raw-key', repeat('b', 64))
$$, '23514', null, 'request identity must be a SHA-256 hex digest');

select throws_ok($$
  insert into sellbase.refunds
    (store_id, payment_id, amount, reason, request_key_hash, request_body_hash) values
    ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016',
     100, 'Invalid body hash', repeat('c', 64), repeat('x', 64))
$$, '23514', null, 'request body hash must be a SHA-256 hex digest');

set local role anon;
select throws_ok('select request_key_hash from sellbase.refunds', '42501', null,
  'anonymous users cannot read refund request bindings');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-00000000dead"}', true);
select is_empty('select request_key_hash from sellbase.refunds',
  'non-staff users cannot read refund request bindings');
select throws_ok($$
  insert into sellbase.refunds (store_id, payment_id, amount, reason)
  values ('10000000-0000-4000-8000-000000001016', '30000000-0000-4000-8000-000000001016', 100, 'Unauthorized')
$$, '42501', null, 'authenticated users cannot create refund claims directly');
reset role;

select * from finish();
rollback;
