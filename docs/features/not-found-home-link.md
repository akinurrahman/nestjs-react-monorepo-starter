---
name: not-found-home-link
status: planning
# planning | "awaiting approval: <gate>" | in progress | done
branch: feat/not-found-home-link
slice: none
# none, or "<n> of <total>"
created: 2026-11-30
---

# Not found page link back home

## Brief

- Goal: Give the unknown-route 404 page a link back home.
- Behaviour: Visiting any unknown path still shows "Not found" with "This page does not exist. The link may be out of date.", plus a "Go to home" link styled as a button that navigates to "/".
- In scope: an action link on the catch-all NotFoundState in `apps/web/src/app/routes.tsx`; a component test that the link renders with href "/"; the "unknown path" browser step in `apps/browser-tests/tests/routes.spec.ts` checks the link.
- Apps: web
- DB change: no

## Out of scope

- A new standalone 404 page or a layout outside the shell
- "Go home" links on record-level NotFoundState uses (e.g. the user edit page)
- api 404 handling, a server-side 404 status for SPA paths
- A redesign of NotFoundState or EmptyState

## Plan

### web

Files: TBD

- [ ] TBD

Tests:

- [ ] TBD

### Risks and open questions

- TBD

### Finish

- [ ] kit:verify passes, status done

## Migration

- SQL: none
- Destructive: none
- Approved: n/a

## Decisions

- 2026-11-30: Brief confirmed. Use a router Link styled as a button, not a button calling navigate; tests assert the href.

## Later

- none
