# Edge jobs database startup

Status: implemented and source-qualified; acceptance of the rebuilt hosted jobs artifact remains pending.

## Observed problem and scope

A guarded empty-worker invocation returned HTTP 200 with no processed events,
failed work or delivered webhooks, and its captured business projections remained
unchanged. The fresh observed worker nevertheless spent about 75 seconds in
`checkout.release_expired`, its first awaited database phase. Gateway and handler
durations confirm the long invocation. A different earlier worker completed
promptly. These observations reproduce an intermittent startup delay without
identifying a driver, network or runtime cause.

The API and webhook entrypoints already await their existing store lookup during
module initialization ([API startup](edge-api-startup.md),
[webhook startup](edge-webhooks-startup.md)). The jobs entrypoint now uses that
same lifecycle pattern. A shorter handler phase alone will not establish an improvement:
the hosted check must retain Boot and total gateway duration as well.

## Implementation

1. Construct the existing jobs dependencies once, preserving
   `applicationName: 'sellbase-jobs'` and every connection option.
2. Await their existing `storeId()` lookup before registering `Deno.serve`.
3. Catch a failed lookup without logging its raw error, then register the existing
   handler. The installer deploys functions before creating the store, so missing
   store state must not make module initialization fatal.
4. Keep the same dependencies and SQL client for authorized job runs. Jobs normally
   operate on global eligible work; the startup lookup does not scope or authorize
   that work. A later request retries database access through the existing job
   queries, rather than adding a new per-request store lookup.

This adds one read-only store lookup during worker initialization. It does not run
jobs, resolve provider secrets, send email or call a provider during startup. No
schema, pool, endpoint, timeout, driver, package, scheduler, API or webhook changes
are included. Existing phase logs and safe error responses remain unchanged.

## Availability and authentication

Every cold request waits for the initial lookup to settle before the handler is
registered, including requests that will receive HTTP 401. During a database
outage that can include the connection timeout. Once serving, the existing exact
service-role bearer check still rejects an unauthorized request before any
additional SQL or job work. The initialization query does not authenticate a
request and never changes the scheduler's authorization contract.

## Deterministic regression

Exercise the real jobs entrypoint, adapter factory, dependency construction and
empty-worker implementation. Mock only the database factory and external network
boundary, with empty SQL results for job eligibility. Use deferred promises to
test ordering rather than elapsed-time assertions.

- Hold the startup store lookup pending. No HTTP handler may be registered until
  it settles. Only that store read may occur during startup. After release, an
  unauthorized request must produce HTTP 401 without more SQL; one authorized
  empty run must return the exact existing summary using the same SQL client.
- Return no store during startup. Serving must still begin; authorization remains
  intact and a later authorized empty run must work without a module restart.
- Reject the startup connection with synthetic sensitive text. Startup must
  remain silent. A continuing database failure must produce the existing safe
  HTTP 503, and a later successful empty run must recover using the same client.
  No raw connection text or external request may be observed.

The existing entrypoint-test dependency fixture now has an explicit store lookup
so the startup path is not silently satisfied by a caught TypeError. Its existing
authorization, phase correlation, timing and safe-error regressions remain in the
focused qualification.

## Local qualification

Add the new startup test first and retain its failures against the unchanged jobs
entrypoint. The three cases must fail because no startup lookup occurs; no wall
clock performance claim follows from those tests. Apply the implementation and
the existing fixture correction, then run:

```bash
pnpm --filter @sellbase/api exec vitest run test/edge-jobs-startup.test.ts test/edge-jobs.test.ts test/edge-api-startup.test.ts test/edge-webhooks-startup.test.ts
pnpm --filter @sellbase/api test:integration
pnpm test
pnpm typecheck
pnpm lint
pnpm docs:check
pnpm exec prettier --check packages/api/src/edge/jobs.ts packages/api/test/edge-jobs.test.ts packages/api/test/edge-jobs-startup.test.ts docs/plans/edge-jobs-startup.md CHANGELOG.md
pnpm --filter @sellbase/api build
```

Use the already qualified disposable local database for the complete API suite;
do not reset an unrelated retained stack. Record exact commands, runtime, source,
pass counts and failures. Run database assertions if required by the release
gate; this patch adds no migration or SQL policy. Browser E2E and a full local
installer need their separately configured stack and fixtures, and cannot be
claimed from these startup tests.

The build regenerates all three function artifacts. Review and deploy only the
qualified jobs artifact for this bounded acceptance. Never hand-edit generated
function output. The public API contract is unchanged, so no generated OpenAPI or
SDK output should change; keep the generated-document check as a drift gate.

## Completed source qualification

All three new startup cases failed against the unchanged entrypoint, then passed
with this correction. The red run observed the handler being served before a
lookup, and zero startup SQL calls where one was required. The qualified source
then passed the following checks in the existing Windows validation workspace:

| Gate                                                           | Result                             |
| -------------------------------------------------------------- | ---------------------------------- |
| Jobs, API and webhook startup plus jobs entrypoint regressions | 21 tests passed across 4 files     |
| Full API integration suite                                     | 329 tests passed across 31 files   |
| Existing workspace unit suites                                 | 360 tests passed; 3 existing skips |
| Workspace typecheck                                            | Passed                             |
| Workspace lint                                                 | Passed                             |
| Generated documentation check                                  | Passed                             |
| Changed-file formatting                                        | Passed                             |
| API function build                                             | Passed                             |

The focused run includes the three new jobs startup cases. These results qualify
initialization ordering, same-client reuse, missing-store availability, safe
connection failure and recovery, and the existing authentication/phase logging
behavior. The full API and unit suites remain green. The change adds no migration
or database-policy modification.

Hosted acceptance of the rebuilt jobs artifact remains pending. These source
results do not establish a total-latency improvement, cold hosted behavior,
installer/restore completion or browser E2E acceptance. Retain the exact built
jobs files and their source/tree/hash mapping before deployment. The hosted check
below must account for Boot and total gateway duration as well as handler phases.

## Hosted acceptance

After source review and local qualification, retain source/tree IDs and hashes of
the built jobs files. Deploy that exact jobs artifact only to the designated QA
project and read back version/archive identity. Keep private project, provider and
installation identifiers in the operational evidence repository.

Use a new reviewed global eligibility guard for the deployed source and current
schema. Every eligible and stronger future-work count must be zero. Save the
closest before snapshot, invoke the existing scheduler capability exactly once,
then retain the same request ID until its response is known. An initially absent
response is not permission to invoke again. Require HTTP 200, the exact empty-work
summary and unchanged captured after-projections.

Correlate gateway, execution, Boot, application request and application boot IDs.
Retain first database phase, handler, Boot and total gateway durations. A fresh
observed worker and acceptable total latency are required to qualify this run;
an improvement in handler duration alone may merely move the wait into startup.
Quiet application eligibility is not a globally idle or paused database claim.
Preflight itself touches the database. Do not introduce warm-up probes or repeat
requests solely to obtain a faster result.

Pool expansion, later reconnection behavior and the cause of the intermittent
wait remain separate questions. No production rollout or broader performance
guarantee follows from this candidate or one bounded QA observation.
