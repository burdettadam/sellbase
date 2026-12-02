# Admin Auth verification and integration plan

Base: `eeaf2a1ff6a86b415e627281e1fb2c0fb4be72f1`. Verified on 2 December 2026.

## Integration plan

Integrate the four reviewed Admin files: the Auth context, password-setup form,
and their two regression suites. Keep the change confined to client Auth state
and password submission handling. Complete hosted Auth acceptance separately.

## Changes

The Auth context clears stale invite/recovery state when a session is absent,
handles rejected initial session reads, and prevents a late initial read from
overriding a newer Auth event. Callback hints require the exact callback type,
both token fields and no reported Auth error.

Password setup now permits retry after returned or rejected errors, honors form
validity and prevents duplicate submissions while an update is pending.

## Native verification

| Check | Result |
| --- | --- |
| Baseline regression control | 20 failed, 6 passed out of 26; three synthetic unhandled rejections. |
| Fixed regression suite | 50/50 passed: 18 Auth-state, 8 password-setup and 24 existing login cases. |
| Admin TypeScript | Full `noEmit` check passed. |
| ESLint and Prettier | Focused checks passed for all four changed or added files. |

The tests mock Supabase Auth SDK responses and events. They verify component
state transitions, rejection recovery, duplicate-submit protection and existing
login behavior. They do not establish real token validity, email-link delivery,
hosted callback ordering or session persistence across real browser sessions.
Hosted Auth acceptance and deployment remain pending.
