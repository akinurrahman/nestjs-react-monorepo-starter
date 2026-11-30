---
name: user-last-login-at
status: in progress
# planning | "awaiting approval: <gate>" | in progress | done
branch: feat/user-last-login-at
slice: none
# none, or "<n> of <total>"
created: 2026-11-30
---

# User last login time

## Brief

- Goal: Record when each user last logged in with their credentials, and show it.
- Behaviour: A successful `POST /api/auth/login` sets the user's `lastLoginAt`
  to now. A failed login (unknown email, wrong password, inactive user) and a
  token refresh leave it unchanged. Every public user in a response (login,
  refresh, me, users list and read) carries `lastLoginAt`: an ISO datetime,
  or `null` for a user who never logged in. The login response carries this
  login's time. The users list page shows a "Last login" column, "Never" for
  a user who never logged in.
- In scope:
  - `lastLoginAt` column on User: nullable, no default, no backfill,
    `Timestamptz(3)` and snake_case mapped like `createdAt`, with its migration
  - `publicUserSchema` in shared: `lastLoginAt` as a nullable ISO datetime
  - the users mapper
  - a users repository method that sets it, called from auth login
  - a failed `lastLoginAt` write never leaves a session behind (one
    transaction with session creation, or written before the session)
  - "Last login" column on the users list page
- Apps: shared, api, web
- DB change: likely (one nullable column)

## Out of scope

- A login history or an audit table
- Backfilling existing users
- Sorting or filtering the users list by last login
- Recording refreshes, logouts or failed attempts
- The account page

## Plan

### shared

Files: `packages/shared/src/auth.ts`, `packages/shared/src/auth.spec.ts`

- [ ] `publicUserSchema` gains `lastLoginAt: z.iso.datetime().nullable()`,
      after `isActive`. `PublicUser` follows.
- [ ] The `auth.spec.ts` USER fixture gets `lastLoginAt: null`.

Tests:

- No new shared spec: a plain nullable field with no refinement,
  transform or message (testing-standards rule 7). The existing
  `publicUserSchema` cases keep running with the fixture updated.

This phase does not commit alone: once `PublicUser` gains the field, the
mapper and the web fixtures fail typecheck. It lands in the api commit.

### database

Files: `apps/api/prisma/models/user.prisma`, a new migration
`apps/api/prisma/migrations/<timestamp>_user_last_login_at/`

- [ ] After `createdAt`:
      `lastLoginAt DateTime? @map("last_login_at") @db.Timestamptz(3)`.
      No default, no backfill.
- [ ] `migrate dev --create-only --name user_last_login_at`, SQL shown at
      the migration gate. Expected:
      `ALTER TABLE "users" ADD COLUMN "last_login_at" TIMESTAMPTZ(3);`

### api

Files: `apps/api/src/users/users.repository.ts`,
`apps/api/src/users/users.mapper.ts`, `apps/api/src/auth/auth.service.ts`,
`apps/api/src/auth/auth.service.spec.ts`,
`apps/api/src/users/users.service.spec.ts` (USER fixture only),
`apps/api/test/auth.e2e-spec.ts`, `apps/api/test/users.e2e-spec.ts`,
`apps/web/src/test/auth-fixtures.ts`, `apps/web/src/test/user-fixtures.ts`

- [ ] `UsersRepository.recordLogin(id: string, at: Date): Promise<User>`: a
      plain `user.update` setting `lastLoginAt` alone. Its own method, not a
      key on `UpdateUserData`, so the admin update path cannot write it.
- [ ] `toPublicUser`: `lastLoginAt: user.lastLoginAt?.toISOString() ?? null`.
- [ ] `AuthService.login`: once the password and `isActive` checks pass,
      `const loggedIn = await this.users.recordLogin(user.id, now)` runs
      first, then `sessions.deleteDead` and `sessions.create`, then
      `issue(loggedIn, session)`, so the response carries this login's time.
      A failed `recordLogin` throws before any session exists. `refresh` is
      not touched.
- [ ] Web test fixtures (`testUser`, `makeUser`) get `lastLoginAt: null`, or
      web typecheck fails on this commit.

Write first, not a transaction: the brief allows either, a single update
needs no transaction (backend rule 8), and a transaction would span the
users and sessions repositories, which the repository pattern does not
offer. The cost: if `sessions.create` fails after `recordLogin`, the
stored time names a login that answered 500. Accepted, it is the order the
brief asked for.

Tests, unit (`auth.service.spec.ts`, `describe('AuthService.login')`):

- [ ] `records the login before creating the session, and returns its time` -
      on valid credentials, `recordLogin` is called once with the user id and
      a Date; its `invocationCallOrder` is lower than `sessions.create`'s;
      `result.user.lastLoginAt` is the ISO string of the row `recordLogin`
      returned.
- [ ] `creates no session when recording the login fails` - `recordLogin`
      rejects; `login` rejects with that error; `sessions.deleteDead` and
      `sessions.create` are not called.
- [ ] `does not record a login for %s` (`it.each`: a wrong password, an
      inactive user, an unknown email) - rejects with `INVALID_CREDENTIALS`,
      `recordLogin` not called.

Tests, e2e (`test/auth.e2e-spec.ts`):

- [ ] `POST /api/auth/login`, existing `returns a token and the user, and
  sets the refresh cookie`: the exact user body gains `lastLoginAt`,
      equal to the stored row's `last_login_at` read after the request.
- [ ] `POST /api/auth/login`, new `stores the login time on success` - a
      fresh user has `lastLoginAt` null; after login the stored value is
      between timestamps taken before and after the request.
- [ ] `POST /api/auth/login`, existing same-401 test: after the three
      refused attempts, both stored users still have `lastLoginAt` null.
- [ ] `POST /api/auth/refresh`, new `leaves the last login time unchanged` -
      log in, read the stored time, refresh (200), stored time is equal and
      the body's `user.lastLoginAt` is that same value.
- [ ] `GET /api/auth/me`, existing key list gains `lastLoginAt`.

Tests, e2e (`test/users.e2e-spec.ts`):

- [ ] `returns the public shape of each user`: the signed-in admin's row
      carries `lastLoginAt` equal to its stored value (non-null, it just
      logged in).
- [ ] The create test's exact body gains `lastLoginAt: null`, the
      never-logged-in shape.

Mutation checks: drop the `recordLogin` call; move it after
`sessions.create`; move it before the password check; call it in
`refresh`; map `lastLoginAt` from `createdAt`. Each must fail a named
test.

### web

Files: `apps/web/src/features/users/components/user-columns.tsx`,
`apps/web/src/features/users/pages/user-list-page.spec.tsx`

- [ ] A "Last login" accessor after "Created", `meta: { hideBelow: 'md' }`,
      cell `formatDateTime(value)` in a `whitespace-nowrap` span when set,
      "Never" when `null`. `formatDateTime` from `@/lib/date`, no inline
      `Intl`.

Tests (`user-list-page.spec.tsx`):

- [ ] `shows each user's last login, or Never` - `serveUsers` with one user
      whose `lastLoginAt` is set and one with null; the first row shows
      `formatDateTime(value)`, the second shows "Never", and the header
      "Last login" is present. Mutation checks: render `createdAt` instead;
      render "-" for null.

No browser test: a column of text is not something only a real browser
decides (testing-standards rule 12), and no page is added.

Commits:

- [ ] `feat(api): record when a user last logged in` (shared, database,
      api, the web fixtures; the model and its migration together)
- [ ] `feat(web): show last login on the users list`

### Risks and open questions

- If `sessions.create` fails after `recordLogin`, the stored time names a
  login that answered 500 (the cost of writing first, above).
- Two logins at once: last write wins. No rule depends on it, so no lock
  and no race test.
- `users.e2e-spec.ts` tests that compare whole bodies after `signInAdmin`
  now see a non-null `lastLoginAt` for the admin. Only the shape test above
  compares the admin's own row in full; any other that breaks gets the
  stored value, not a loosened matcher.

### Finish

- [ ] kit:verify passes, status done

## Migration

- SQL: not yet created
- Destructive: none
- Approved: no

## Decisions

- 2026-11-30: Brief confirmed. "Never" for a null last login on the list;
  the login response returns this login's time.
- 2026-11-30: Plan approved. recordLogin runs before the session is
  created, no transaction. The rejecting-recordLogin unit test (no
  deleteDead, no sessions.create) is the one asked for at approval.

## Later

- none
