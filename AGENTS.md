# AGENTS.md

All project rules, coding style, architecture guidelines, and conventions are defined in [CLAUDE.md](./CLAUDE.md). Read and follow CLAUDE.md before proceeding with any task.

- Repository functions that read beyond the active workspace's own rows must carry the word `visible` in their name (e.g. `findVisible`, `listVisibleByTag`). Functions without `visible` in the name must be scoped to the active workspace.

## Cloud Agent

The VM image can place Node 22 ahead of Node 24 on `PATH` (`/exec-daemon/node`). This repo requires Node 24, and `better-sqlite3` is built for that runtime. Put `/usr/local/bin` first before install, dev, or test commands:

```bash
export PATH="/usr/local/bin:$PATH"
```

Node 24.22.2 is at `/usr/local/bin/node`. The app dev server listens on port 3000 (`http://app.bios.localhost:3000`) and the files server listens on port 3001 (`http://uploads.bios.localhost:3001`). Sign in at http://app.bios.localhost:3000 so the origin matches `BETTER_AUTH_URL` and shares the `bios.localhost` site with `uploads.bios.localhost`. When `.env` is missing, setup copies `.env.example` and generates `BETTER_AUTH_SECRET`. On boot, migrations are applied, and `admin@example.com` is created with password `password123` when that user is missing.
