# MCP eval

Run an agent (Grokbot or any MCP client) against a throwaway bios workspace and measure how it uses the tools.

Everything lives in `.mcp-eval/` at the repo root, which git ignores.

## 1. Seed

```bash
pnpm mcp-eval:seed            # first time
pnpm mcp-eval:seed --reset    # wipe and reseed
pnpm mcp-eval:seed --dir /tmp/bios-eval
pnpm mcp-eval:seed --port 3001  # when 3000 is taken
```

A relative `--dir` is resolved from the folder you run the command in. `--port` (default 3000) sets the port in the printed start command and in `keys.json`'s endpoint.

This creates `app.db` (auth and settings) and `workspaces/`, and writes three keys to `keys.json`:

| key           | can do                                                 |
| ------------- | ------------------------------------------------------ |
| `full`        | everything                                             |
| `fitnessOnly` | read and write in Fitness only, no schema changes      |
| `readOnly`    | read everything, no write tools                        |

The workspace is `eval-personal` (Australia/Brisbane, `YYYY-MM-DD` daily notes), with:

- Areas Fitness (FIT), Work (WORK), Personal (PER)
- Types Workout (Muscle Group, Weight (kg), Reps) and Task. No Book type, on purpose
- FIT-1 Upper Body Push, done two days ago: Bench Press 3 × 8 at 60 kg with 60 s rests, Overhead Press 40 kg × 10, Tricep Pushdown 25 kg × 12
- WORK-1 Ship Q4 roadmap
- Goal Run a Half Marathon
- Today's daily note with a paragraph and drawing `eval-sketch-1`

You can sign in to the app as `eval@example.com` / `eval-password-123` to look at what the agent did.

## 2. Start bios against it

The seed prints the exact command. It looks like:

```bash
APP_DATABASE_PATH=$PWD/.mcp-eval/app.db \
WORKSPACE_DATABASES_DIR=$PWD/.mcp-eval/workspaces \
MCP_TELEMETRY_LOG=$PWD/.mcp-eval/telemetry.jsonl \
TURSO_ORGANIZATION= TURSO_API_TOKEN= \
PORT=3000 \
BETTER_AUTH_URL=http://localhost:3000 \
pnpm --filter @knight-os/web exec vite dev --port 3000
```

The empty `TURSO_*` values keep workspace data in local files even if `.env` has Cloud credentials.

## 3. Connect the agent

- URL: the `endpoint` in `keys.json`, like `http://localhost:3000/api/mcp` (Streamable HTTP). Two modes:
  - `http://localhost:<port>/api/mcp` (full): every tool the key can use is in `tools/list`.
  - `http://localhost:<port>/api/mcp?mode=compact` (compact): `tools/list` has the six core tools (`get_workspace_overview`, `list_activities`, `save_activity`, `control_timer`, `get_or_create_daily_note`, `get_document`) plus `bios_describe`, `bios_read` and `bios_write`. The agent finds the other tools with `bios_describe` and runs them with `bios_read` (read-only tools) or `bios_write` (tools that change data). Any other `mode` gets a 400 `INVALID_MODE`.
- Header: `Authorization: Bearer <key from keys.json>`
- Optional header: `x-mcp-scenario: <scenario id>` tags every tool call in the log

Browser clients must send an `Origin` of the app URL or localhost. Add other origins with `MCP_ALLOWED_ORIGINS=https://a.example,https://b.example`.

Every request's `Host` (and the request URL's host) must also be the host of `BETTER_AUTH_URL`, or a 403 `FORBIDDEN_HOST` comes back; this stops DNS rebinding. Outside production, `localhost`, `127.0.0.1` and `[::1]` always pass. In production they pass only when the app itself is served on loopback. Behind a reverse proxy or tunnel that forwards a different `Host` (an internal name, or a second public name for the MCP endpoint), list each one with `MCP_ALLOWED_HOSTS=mcp.example.com,bios-internal:3000`. Prefer making the proxy keep the original `Host`.

Mint keys for a real workspace with `pnpm --filter @knight-os/auth mint-mcp-key` (`--expires-in <days>` for a key that runs out, 1 to 365), and revoke one with `pnpm --filter @knight-os/auth revoke-mcp-key --email <email> --workspace <slug> --key <key id>`. `delete_permanently` confirmations are signed with a key derived from `BETTER_AUTH_SECRET`; without it permanent deletes are refused.

Run each scenario in `scenarios.json` in a fresh chat, using the key it names. Send `prompt`, then `followUp` if there is one. Grade the reply against `expect.pass` and `expect.fail`. Set `x-mcp-scenario` to the scenario id, or restart the client with a new header per scenario. Some scenarios change the data (timer-lifecycle needs a workout due today), so run them in order or reseed between runs.

## 4. Summarize

```bash
pnpm mcp-eval:summarize                       # .mcp-eval/telemetry.jsonl
pnpm mcp-eval:summarize /tmp/bios-eval/telemetry.jsonl
```

You get one row per scenario: tool calls, errors, response KB, estimated tokens (bytes / 4), total server ms, and the tool sequence. Failed calls show as `tool!ERROR_CODE`. Calls without a scenario header are grouped under `(none)`.

When any call came through compact mode, a `mode` column shows `full`, `compact` or `compact+full` per row. A call made through `bios_read` or `bios_write` is logged once, under the tool it ran (like `save_drawing`), so sequences compare across modes. To compare the two, run the same scenario once per endpoint with different `x-mcp-scenario` values, like `timer-lifecycle-full` and `timer-lifecycle-compact`.
