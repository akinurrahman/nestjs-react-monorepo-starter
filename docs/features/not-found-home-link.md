---
name: not-found-home-link
status: in progress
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

NotFoundState (`apps/web/src/systems/ui/not-found-state.tsx`) already has an
optional `action` slot, passed to EmptyState. No change to it, and no new
systems piece, so the theme preview page is untouched.

The route error boundary (`apps/web/src/app/route-errors.tsx`) already renders
a "Go home" link: a router `Link` to "/" styled with
`buttonVariants({ variant: 'outline' })` and a `House` icon, not a Button
rendering a Link (Base UI would give the anchor role="button"). The 404 is
that JSX's second caller, so it earns a component file.

Files:

- add `apps/web/src/app/go-home-link.tsx`: `GoHomeLink`, the existing Link
  JSX moved as is, with its comment
- change `apps/web/src/app/route-errors.tsx`: use `GoHomeLink`
- change `apps/web/src/app/routes.tsx`: pass `action={<GoHomeLink />}` to the
  catch-all NotFoundState
- change `apps/web/src/app/route-errors.spec.tsx`: one new test

Commits:

- [ ] `refactor(web): move the go home link into its own component`
      (route-errors.tsx and go-home-link.tsx, no behaviour change, the
      existing "offers Reload and Go home from a page error" test covers it)
- [ ] `feat(web): link the not found page back home` (routes.tsx and the
      new test)

Tests:

- [ ] `apps/web/src/app/route-errors.spec.tsx`: `links the 404 back home` -
      renderApp at `/no/such/page`; inside `main`, the role `link` named
      "Go home" has `href="/"` (a link, so not a button); clicking it shows
      "home page". Mutation checks: drop the `action` prop, change `to` to
      another path, swap in a Button calling navigate; each must fail it.

### Risks and open questions

- Label: the brief said "Go to home"; the plan uses "Go home" to match the
  error page. Say if you want "Go to home" instead (then the 404 passes its
  own label, or both change).
- Browser test: the brief listed extending the "unknown path" step in
  `apps/browser-tests/tests/routes.spec.ts`. Dropped from the plan:
  kit:testing-standards rule 12 keeps browser tests to what only a real
  browser decides, and the existing step already proves the 404 renders in a
  real browser. The link and its href are covered in the web spec. Say if you
  want the browser assertion anyway.
- A signed-out user following the link lands wherever "/" sends them today
  (login). Unchanged.

### Finish

- [ ] kit:verify passes, status done

## Migration

- SQL: none
- Destructive: none
- Approved: n/a

## Decisions

- 2026-11-30: Brief confirmed. Use a router Link styled as a button, not a button calling navigate; tests assert the href.
- 2026-11-30: Plan approved. Label "Go home", no browser test. The click step
  runs signed in (renderApp's default test ADMIN), so "/" renders the test
  home page and the test asserts it.

## Later

- none
