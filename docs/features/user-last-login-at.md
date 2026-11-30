---
name: user-last-login-at
status: planning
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

### Risks and open questions

### Finish

- [ ] kit:verify passes, status done

## Migration

- SQL: not yet created
- Destructive: none
- Approved: no

## Decisions

- 2026-11-30: Brief confirmed. "Never" for a null last login on the list;
  the login response returns this login's time.

## Later

- none
