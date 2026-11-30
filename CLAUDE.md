# CLAUDE.md

Monorepo starter template: NestJS API, React web app and a shared package.
Every rule here is decided. If something seems wrong, ask before working around it.

## Stack

Node 26 (24 supported), pnpm 10.18, Turborepo 2.11, TypeScript 6, NestJS 12 (ESM),
Prisma 7.10 with @prisma/adapter-pg, Postgres 18.6 in Docker, Zod 4 + nestjs-zod,
nestjs-pino, Vitest 4, Oxlint.

- Prisma 7 and Turbo 2 may differ from your training data. Read `.claude/skills/prisma-*`
  or the installed docs before changing Prisma code or config. Don't upgrade Prisma to 8.
- Where the Prisma skills and this repo differ, the repo wins. The config is
  `apps/api/prisma7.config.ts`: this Prisma reads it before `prisma.config.ts`, so a new
  `prisma.config.ts` is silently ignored. The seed runs through the compiled build
  (`nest start --entryFile seed`), never `tsx`: esbuild drops the decorator metadata
  Nest's injection needs. The client is generated to `src/generated/prisma`.
- All deps are pinned exact (`save-exact=true`). New deps: pin exact, check peer ranges
  against Nest 12, ask before adding a `peerDependencyRules` entry.
- pnpm enforces a 14-day minimum release age for every package, transitive deps
  included (`minimumReleaseAge` in `pnpm-workspace.yaml`). If an install fails
  because a version is too new, pick an older version. Never add
  `minimumReleaseAgeExclude` entries or lower the setting without asking.
- Temporary: the nestjs-zod peer rules (`pnpm.peerDependencyRules.allowedVersions` for
  `@nestjs/common` and `@nestjs/swagger`) in the root package.json go once nestjs-zod
  declares Nest 12.
- `@types/node` stays on 24 on purpose, so code can't use 26-only APIs. Don't bump it.
- Turbo's cache ignores the Node version. Use `--force` when comparing results across
  Node versions, or a run replays the other version's results.

## Commands

Run from the repo root. One package only: `pnpm --filter @starter/api <script>`
(or `@starter/shared`, `@starter/web`, `@starter/browser-tests`).

| Task                     | Command                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| DB up                    | `docker compose up -d`                                                                     |
| Dev                      | `pnpm dev`                                                                                 |
| Typecheck / lint         | `pnpm typecheck` / `pnpm lint`                                                             |
| Unit tests               | `pnpm test`                                                                                |
| E2E tests                | `pnpm test:e2e` (Postgres must be running, uses `starter_test` from `apps/api/.env.test`)  |
| Prepare e2e DB by hand   | `pnpm --filter @starter/api db:test:prepare`                                               |
| Browser tests            | `pnpm test:browser` (Postgres must be running, builds api and web, uses `starter_browser`) |
| Browser tests, UI mode   | `pnpm test:browser:ui` (builds api and web through Turbo, then opens Playwright UI)        |
| Install test browsers    | `pnpm --filter @starter/browser-tests exec playwright install chromium firefox`            |
| Format / check           | `pnpm format` / `pnpm format:check` (root only, one Prettier config)                       |
| Build                    | `pnpm build`                                                                               |
| Regenerate Prisma client | `pnpm --filter @starter/api db:generate`                                                   |
| Apply migrations         | `pnpm --filter @starter/api db:deploy`                                                     |
| Seed the first admin     | `pnpm db:seed` (through Turbo, so shared is built first)                                   |

New migration: `pnpm --filter @starter/api exec prisma migrate dev --create-only --name <name>`,
show the SQL and wait for approval, then `pnpm --filter @starter/api db:migrate`.
Don't pass `--name` to `db:migrate`: it lands on the chained `prisma generate`.

Running both apps: `docker compose up -d`, then `pnpm dev`. The API exits on boot without the database; web alone: `pnpm --filter @starter/web dev`.

The dev shell may be PowerShell on Windows. Prefer commands that work in both.

<!-- template:start -->

## Init script (template only)

`pnpm init:project` (`scripts/init-project`, a workspace package so the gate covers it)
turns a fresh copy of this template into a named project, once, then deletes itself and
every `<!-- template:start/end -->` block in this file and README.md.

- Pure logic in `init-project.lib.ts`, unit-tested. I/O, prompts and steps in
  `init-project.ts`. Both run by Node's type stripping before `pnpm install`: `node:`
  imports only, `.ts` extensions on relative imports.
- `smoke.ts` (`pnpm --filter @starter/init-project smoke`) clones the repo to a temp
  folder, initializes it under its own compose name and port, runs the full gate there
  and checks for leftover "starter". It starts a Postgres container: ask first.
- A change to a template name, an env key, or a line the script rewrites or fills in
  (see `rewriteFile`, `renderApiEnv`) updates the script in the same change.

<!-- template:end -->

## Layout (apps/api)

- `src/config/`: env schema, `configureApp`, http, swagger, logger, throttler
- `src/common/`: errors, filter, interceptor, pagination, swagger decorators, middleware,
  `reporting/report-error.ts` (the one hook for error monitoring, a no-op by default)
- `src/database/`: PrismaService
- `src/auth/`: login, refresh, sessions, the JWT, roles and throttler guards, the cookie
  and passwords
- `src/users/`: the golden module (controller, dto, mapper, repository, service, module)
- `src/health/`: minimal module layout (dto, repository, service, controller, module)
- `src/seed.ts`: seeds the first admin (`pnpm db:seed`), outcome logic in `seed-outcome.ts`
- `src/generated/`: Prisma client, gitignored, never edit
- `prisma/schema.prisma`: generator and datasource only. Models in `prisma/models/<domain>.prisma`
- `test/`: e2e specs

## Backend (apps/api)

The full spec lives in the `kit:backend-architecture-nestjs` skill
(`node-fullstack-workflow` marketplace, `kit` plugin). Load it before adding or
changing a module, endpoint, service method, repository query, DTO, Prisma model,
role check or env var, including small-sounding asks.

Headlines:

- `src/users/` is the golden module, `src/health/` the minimal one. `.js` on every
  relative import.
- Only repositories inject PrismaService. Services own the rules, throw AppError
  subclasses (never HttpException) and hand repositories data built field by field.
- Controllers return plain values, the interceptor wraps. Lists take `PaginationQueryDto`,
  or a `List<Entities>QueryDto` extending `paginationQuerySchema` once filters arrive, and
  return `paginate(items, total, query, summary?)`.
- Request body schemas use `z.strictObject`.
- `configureApp` is the only app setup. `main.ts` and every e2e spec use it. Nothing
  registers routes or middleware after it.
- Probes (`/health`) stay unprefixed, public and unthrottled.
- Env through `env.schema.ts`, `.env.example` and ConfigService, never `process.env`.
- Never log request bodies or user data. Prisma error messages only in development.

## packages/shared (@starter/shared)

Code both api and web import. Consumed as built `dist` through package `exports`, not
source: Turbo builds it first (`^build` on build, dev, typecheck, test, db:seed). If an import
fails outside Turbo, run `pnpm --filter @starter/shared build`.

- Goes in: request schemas, response types (`ApiResponse`, `PaginatedResponse`), error
  and pagination schemas, enums, constants.
- Stays in api: `createZodDto` classes, `paginate()` / `PaginatedResult`, the env schema,
  anything touching Nest, Prisma or Express.
- Imports only `zod` (peer dependency, same exact version as the api's, one copy in the
  install so `instanceof ZodError` holds). No Nest, Prisma, React or Node APIs.
- ESM, `.js` on relative imports. Everything public goes through `src/index.ts`.
  Consumers import `@starter/shared`, never deep paths.
- Schema tests live here as `*.spec.ts` next to the schema. Cases: kit:testing-standards.

## Web (apps/web)

React 19, Vite 8, React Router 8 (data mode), TanStack Query 5 and Table 9,
Tailwind 4, shadcn on Base UI, react-hook-form, zustand, sonner, msw. The
full spec lives in the `kit:frontend-architecture` skill
(`node-fullstack-workflow` marketplace, `kit` plugin). Load it before
touching `src/app`, `src/features`, `src/systems` or `src/lib`, including
small-sounding asks ("add a filter", "wire this to the API").

Headlines:

- Layers point down only: app -> features -> systems -> components/ui -> lib.
  Features talk through `index.ts` only.
- All HTTP through `apiCall` / `apiCallPaginated`, called from `*.api.ts`.
  Mutations own invalidation and the success toast; pages own navigation.
- Enums are `createLookup`; URL filters via `defineUrlFilters`.
- Semantic tokens only. Touch targets 40px below `sm`, 32-36px from `sm`.
- Routes are denied by default; metadata in `handle` on the route config.

## Database

- Prisma names are camelCase, mapped to snake_case with `@map` / `@@map`.
- IDs: `uuid(7)` stored as `@db.Uuid`.
- DateTime fields use `@db.Timestamptz(3)`.
- Never edit a migration that has run outside your machine. Make a new one.

## Tests

- Unit: `*.spec.ts` next to the code, never touch the DB (override PrismaService or the repository).
- E2E: `test/*.e2e-spec.ts`, real AppModule through `configureApp`, test-only controllers
  for anything not yet in the app.
- Migration drift: `test/migrations.e2e-spec.ts` fails `test:e2e` when the schema and the
  migrations differ. A model change always lands with its migration.
- Local port: e2e and browser tests move their database URLs to `DB_PORT`, from the shell
  or the root `.env` (Turbo passes it through). The drift check also creates a shadow
  database named after the test one, with `_shadow` before `_test`.
- Browser: `apps/browser-tests`, Playwright in Chromium and Firefox, CI runs it on every
  PR. Pages without a nav entry are listed by hand in `tests/routes.spec.ts`. When a
  browser test is needed and when to run it locally: kit:testing-standards.
- What to test, how much and mutation checks: the kit:testing-standards skill. Load it
  before writing or reviewing a test.

## Git

- Don't commit until told "commit". Never push unless told.
- One reason per commit, conventional commits. Each commit passes kit:verify on its own.
  Run kit:verify before proposing a commit or a PR.
- Ask before doing anything outside the task. Report anything you did that wasn't asked for.
- Formatting and lint config live at the root only (`.prettierrc`, `.prettierignore`,
  `.oxlintrc.json`). Don't add per-package configs. Package-specific lint rules go in an
  `overrides` entry, and an override that changes a plugin's rules must list that plugin.
- LF line endings everywhere (`.editorconfig`, `.gitattributes`).
- Branches, commit format, PRs, merges and releases: the kit:git-conventions skill. Load
  it before staging, committing, branching or opening a PR.
- If a message starts with `/kit:<name>` but that skill's instructions did not load, say
  so and stop. Do not do the task from memory. Kit commands only load when typed at the
  prompt, not when pasted.
