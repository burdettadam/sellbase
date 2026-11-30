-- Sellbase 0016_refund_request_identity
-- Bind each keyed refund to its durable financial operation. These hashes are
-- independent of the HTTP response cache and must survive cache cleanup.
-- Apply before deploying the matching API; old API workers do not create bindings.
-- Quiesce refund requests during rollout. Keep these additive columns on rollback.
-- Existing refunds remain unbound: never guess identity from amount or reason.

alter table sellbase.refunds
  add column request_key_hash text,
  add column request_body_hash text,
  add constraint refunds_request_identity_complete check (
    (request_key_hash is null and request_body_hash is null)
    or (
      request_key_hash is not null and request_body_hash is not null
      and request_key_hash ~ '^[0-9a-f]{64}$'
      and request_body_hash ~ '^[0-9a-f]{64}$'
    )
  );

create unique index refunds_request_identity
  on sellbase.refunds (request_key_hash)
  where request_key_hash is not null;

comment on column sellbase.refunds.request_key_hash is
  'SHA-256 of JSON [server request scope, Idempotency-Key]. Scope includes store, actor, route and path. Retained for the lifetime of this refund.';
comment on column sellbase.refunds.request_body_hash is
  'SHA-256 of the original request JSON, matching the HTTP idempotency contract. Reusing the bound key with a changed body is rejected.';

insert into sellbase.schema_version (version, sellbase_version) values ('0016', '0.3.3');
