# Knight OS

A personal operating system for life: issues, documents, habits and goals, organised into workspaces.

Built on the KNAPS stack, with SQLite in place of Postgres and path-based workspaces in place of subdomain tenants.

## Layout

pnpm workspace over `apps/*` and `packages/*`.

| Path | What it is |
| --- | --- |
| `apps/web` | `@knight-os/web`: TanStack Start app (React 19, Vite 8, Tailwind v4, Base UI, Jotai) and the tRPC client |
| `packages/server` | `@knight-os/server`: tRPC routers, use cases, repositories, drizzle schema for the settings tables in the control-plane database |
| `packages/auth` | `@knight-os/auth`: better-auth tables in the control-plane database, workspaces (better-auth organizations), permissions |
| `packages/data` | `@knight-os/data`: workspace data schema, migrations and the data router, one database per workspace |

`packages/server/src` is layered on purpose: `db/` (schema and connection), `data-access/` (repositories), `use-cases/` (business logic), `trpc/` (transport). `CLAUDE.md` has the rules for which layer may do what.

## How data is split

- One control-plane database holds users, sessions, workspaces and members (better-auth tables) next to user and workspace settings. Locally it is `data/app.db` (`APP_DATABASE_PATH`); on Turso Cloud it is `<prefix>app`. Auth and settings track their migrations separately, in `__drizzle_migrations_auth` and `__drizzle_migrations_app`. The plugin's `invitations` table exists but stays empty: invitations are turned off.
- Each workspace gets its own database for everything it owns: `data/workspaces/ws-<workspaceId>.db` locally (`WORKSPACE_DATABASES_DIR`), `<prefix>ws-<workspaceId>` on Turso Cloud. Every table has a `workspace_id`.

Relative paths resolve against the repository root; use absolute paths in production. With `TURSO_ORGANIZATION` and `TURSO_API_TOKEN` set, every database lives on Turso Cloud and no local files are opened; production requires this. `AUTH_DATABASE_PATH` is no longer supported: while it is set, the server and `pnpm db:migrate` refuse to open the local database.

## Workspaces

A workspace is a better-auth organization. Only app admins create workspaces, from `/admin/workspaces`, naming an existing user as its owner; people can't create their own or invite others. Its slug is its address: `/<workspace>` is its home, `/<workspace>/settings/...` its settings. Workspace tRPC procedures take a `workspace` input (the slug), check membership, and put the workspace, role and permissions on `ctx`. Slugs that collide with app routes (`admin`, `sign-in`, `api`, ...) are reserved in `packages/auth/src/utils`.

## Setup

Requires Node 24 and pnpm (pinned in `packageManager`; `corepack enable` picks it up). No Docker.

```bash
pnpm install
```

```bash
cp .env.example .env
```

Set `BETTER_AUTH_SECRET` in `.env` (`openssl rand -base64 32`). If you have a checkout from before auth and settings shared one database, delete its `data/auth.db` and `data/app.db` first; the server refuses to migrate them. Then create the control-plane database:

```bash
pnpm db:migrate
```

Workspace databases are created and migrated on first use.

```bash
pnpm dev
```

There is no public sign-up. Create the first app admin from the terminal; it asks for a password (e.g. `password123`):

```bash
pnpm --filter @knight-os/auth make-admin admin@example.com Admin
```

Open http://localhost:3000 and sign in as `admin@example.com`. Create everyone else at `/admin/users` and their workspaces at `/admin/workspaces`. Passing only an email makes an existing user an app admin.

Password reset emails are printed to the server log.

## Everyday commands

```bash
pnpm typecheck    # tsc (TypeScript 7) in every package
pnpm lint         # eslint (typescript-eslint runs on the TypeScript 6 API)
pnpm test         # vitest in every package
pnpm db:generate  # generate migrations from schema changes (auth, server and data)
pnpm db:migrate   # apply auth and settings migrations to the control-plane database
```

`pnpm db:migrate` migrates the configured control-plane database: the local SQLite file at `APP_DATABASE_PATH`, or the Turso Cloud `<prefix>app` database when `TURSO_*` is set. With `NODE_ENV=production` it refuses to run without Turso. Workspace databases migrate automatically the first time the server opens them.

`pnpm --filter @knight-os/server db:studio` and `pnpm --filter @knight-os/auth db:studio` open drizzle studio on ports 5555 and 5556.

After changing better-auth plugins or options, regenerate the auth schema, then its migration:

```bash
pnpm --filter @knight-os/auth auth:schema
```

Never hand-edit a generated migration. Delete it and regenerate.

## TypeScript 6 and 7

`tsc` is TypeScript 7 (`@typescript/native`). The `typescript` package is aliased to `@typescript/typescript6` because typescript-eslint does not support TypeScript 7 yet. This follows the side-by-side setup from the TypeScript 7.0 release notes. Drop the alias once typescript-eslint supports 7.
# BiOS
