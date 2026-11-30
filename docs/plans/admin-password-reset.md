# Admin password-reset requests

## Problem

The admin handles recovery links and lets the user choose a new password, but the
login screen does not offer a way to request that link.

## Change

- Add a reset request to the existing login form using Supabase Auth's
  `resetPasswordForEmail(email, { redirectTo })`.
- Resolve the redirect with `router.absolute('/')` and remove its fragment, as the
  magic-link flow already does. This preserves custom mounts and static documents.
- Keep invitation/recovery session handling, `SetPassword`, and staff checks.
- Add English and Spanish reset labels and conditional acknowledgement text.
- Validate the existing email input for every request. Share pending/error state
  across login actions, lock concurrent attempts, release pending state on failures,
  and clear previous feedback when the inputs or requested action change.

## Verification

Render the actual Login, Router and UI in jsdom with only the admin context
mocked. Cover root/nested/custom paths and static hash documents; empty and invalid
emails; optional password for reset; returned and thrown failures; pending duplicate
and cross-action requests; both locales; and stale-success cleanup. Preserve the
existing password and magic-link request contracts.

Extend the intercepted Playwright login regressions to `POST /auth/v1/recover`.
Abort unexpected Auth calls, use synthetic addresses, and verify the exact request
destination and acknowledgement. No test should send a real email.

Run targeted admin unit tests, admin and playground typechecks, admin builds,
lint, formatting and the focused browser regressions before marking the change
verified. Existing repository release gates still apply before an upstream PR.

## Limits

This change covers requesting a recovery link. Mocked/intercepted tests do not
prove email delivery, recovery-link consumption or account-enumeration resistance.
Supabase Auth remains responsible for rate limits and configured redirect URLs.
No schema, backend function, dependency, SMTP or template changes are required.

## Executed qualification

The missing-reset control failed against the previous Login. The corrected Admin suite passed 49 tests, including the 24 new Login cases. Six intercepted browser cases passed against both the Next playground and standalone Admin builds with synthetic public settings, zero retries, failures, skips or flakes. The full workspace types, lint, documentation, formatting and builds passed on Node 24.22.3 / pnpm 10.34.5. Two unsupported Testing Library role-query options found by typecheck were removed; exact string name matching is preserved. These results do not establish real email delivery or recovery-token consumption.
