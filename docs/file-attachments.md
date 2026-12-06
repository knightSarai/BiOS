# File attachments

Design spec, 2026-12-06. Covers uploading, storing, serving, syncing, and garbage-collecting images and arbitrary binary files across web, future Expo mobile, and the Agent MCP server.

**Summary:** File metadata lives in each workspace's Turso SQLite database and syncs to every client. File bytes stay out of SQLite in S3-compatible object storage: Cloudflare R2, Tigris, S3, or MinIO in production, and local disk behind the same interface in development. Clients upload directly via presigned PUT and finalize with the server. Neither SQLite nor Yjs stores full URLs. Everything references a `fileId`, and clients build Linear-style URLs under `uploads.<domain>` authenticated by a host-only media cookie on web or a Bearer token on mobile and MCP. File bytes are served by a separate files server (`apps/files`) on its own origin; the app server (`apps/web`) never serves them.

## Naming

`packages/data/src/schema/notebook.ts` already defines an `attachments` table for document-to-entity links (`document_id`, `owner_key`). Binary uploads use `files`, `file_links`, and `file_refs` so the two concepts never collide.

## How it fits what exists

```
Workspace Turso DB (synced to all clients)
├── files         file metadata, verified MIME, dimensions, ThumbHash, status
├── file_links    user-managed attachment trays on activity/document/goal/area
├── file_refs     derived inline references from Yjs documents and activities
└── deletions     soft-delete tombstones (adds "file" kind for D21 Undo)

Object storage (outside SQLite)
└── ws-<workspaceId>/<fileId>   raw file bytes

Document / Activity Y.Doc
└── content       XmlFragment (SCHEMA_VERSION = 1)
    ├── image     atom block { id, fileId, caption, displayWidth }
    └── file      atom block { id, fileId, caption }
```

## Data model (`packages/data`)

All tables live in `packages/data/src/schema/files.ts` and carry `workspace_id`, following the per-workspace database rules.

### `files`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` PK | UUIDv7 (`uuidV7()`). Server- or client-generated so offline mobile can mint IDs without rewriting Yjs later. |
| `workspace_id` | `text` not null | Owning workspace. |
| `storage_key` | `text` not null | `ws-${workspaceId}/${id}`. Stored explicitly so future key layouts do not break older rows. |
| `filename` | `text` not null | Sanitized original filename for display and downloads. |
| `mime_type` | `text` not null | Server-verified MIME type (fallback `application/octet-stream`). |
| `size_bytes` | `integer` not null | Verified byte length from storage `HEAD`. |
| `status` | `"pending" \| "ready"` | Upload lifecycle only. |
| `width` | `integer` nullable | Natural pixel width for images. |
| `height` | `integer` nullable | Natural pixel height for images. |
| `thumbhash` | `text` nullable | ~25-byte base64 ThumbHash for instant offline placeholders. |
| `uploaded_by_user_id` | `text` not null | Authenticated member who uploaded the file (human or MCP actor). |
| `orphaned_at` | `utcTimestamp` nullable | Set by GC when unreferenced; cleared if Undo restores a reference. |
| `created_at` | `utcTimestamp` not null | Creation timestamp. |
| `updated_at` | `utcTimestamp` not null | Last update timestamp. |

Indexes: `(workspace_id, status, updated_at)` and `(workspace_id, orphaned_at)`.

### `file_links` (attachment trays)

Tracks files explicitly attached to an entity outside its rich-text body. All four owner kinds are supported: `activity`, `document`, `goal`, and `area`.

```ts
export const FILE_OWNER_KINDS = ["activity", "document", "goal", "area"] as const
export type FileOwnerKind = (typeof FILE_OWNER_KINDS)[number]
export type FileOwnerKey = `${FileOwnerKind}:${string}`

export const fileLinkId = (fileId: string, ownerKey: FileOwnerKey) =>
  `${fileId}|${ownerKey}`
```

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` PK | `${fileId}\|${ownerKey}` so concurrent attaches converge on one row. |
| `workspace_id` | `text` not null | Owning workspace. |
| `file_id` | `text` not null | References `files.id`. |
| `owner_key` | `text` not null | `FileOwnerKey` (e.g. `activity:<id>`, `document:<id>`). |
| `sort_key` | `text` not null | Fractional index for ordering inside the tray. |
| `created_at` | `utcTimestamp` not null | Creation timestamp. |

Indexes: `(workspace_id, owner_key, sort_key)` and `(workspace_id, file_id)`.

### `file_refs` (derived inline references)

Mirrors `mentions` in `packages/data/src/schema/notebook.ts`. Rebuilt from Yjs whenever document or activity content saves.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text` PK | `${sourceKey}>${fileId}` |
| `workspace_id` | `text` not null | Owning workspace. |
| `source_key` | `text` not null | `"document:<id>" \| "activity:<id>"` |
| `file_id` | `text` not null | References `files.id`. |
| `block_id` | `text` nullable | Block `id` attribute of the `image` or `file` node. |

Indexes: `(workspace_id, source_key)` and `(workspace_id, file_id)`.

Keeping `file_links` separate from `file_refs` means content re-derivation never overwrites manual tray attachments, while GC can still check every live reference in one query.

### Soft-deletion

Add `"file"` to `DELETION_KINDS` in `packages/data/src/schema/helpers.ts`. Deleting or restoring a file writes or removes `deletionKey("file", fileId)` in the `deletions` table, matching documents, activities, folders, goals, and areas.

## Storage (`packages/server`)

A `BlobStore` interface in `packages/server/src/services/blob-store/` isolates object storage from the rest of the app:

```ts
export type BlobStore = {
  preparePut: (input: {
    key: string
    contentType: string
    contentLength: number
    expiresInSeconds: number
  }) => Promise<{
    url: string
    headers: Record<string, string>
    expiresAt: UtcDatetime
  }>
  head: (key: string) => Promise<{
    sizeBytes: number
    contentType?: string
    ready?: boolean
    filename?: string
  } | null>
  readRange: (key: string, start: number, end: number) => Promise<Uint8Array | null>
  getStream: (key: string) => Promise<{
    body: ReadableStream<Uint8Array>
    sizeBytes: number
    contentType?: string
    ready: boolean
    filename?: string
  } | null>
  getBytes: (key: string, options: { maxBytes: number }) => Promise<Uint8Array | null>
  finalize: (key: string, meta: { contentType: string; filename: string }) => Promise<void>
  delete: (key: string) => Promise<void>
}
```

- **Production (`S3BlobStore`).** Uses `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`, configured via `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`. Works unchanged with Cloudflare R2, Tigris, AWS S3, or MinIO.
- **Development (`LocalBlobStore`).** Writes files under `data/blobs/` (configurable via `BLOBS_DIR`) and mints an HMAC-signed `PUT <FILES_BASE_URL>/upload/:token` URL that the files server receives. Local dev runs the exact same presigned PUT flow without cloud credentials.
- **Write once.** A key is written at most once. `S3BlobStore` signs `If-None-Match: *` into the presigned PUT, so the bucket refuses a second write to the key with `412 Precondition Failed` (AWS S3 can also answer `409 Conflict` when a delete races the write). `LocalBlobStore` commits the upload with an atomic `link()` that fails if the blob already exists and answers `409 Conflict`; the `.meta.json` sidecar is only written by the upload that won that link. A PUT that fails before it completes leaves nothing behind and can be retried with the same URL. The S3 protection depends on the provider honouring `If-None-Match` on `PutObject`: AWS S3 and Cloudflare R2 document it; a provider that ignores the header silently allows the overwrite.
- **Serving metadata on the blob.** `finalize` commits the verified `contentType`, the sanitized `filename` and `ready` onto the stored blob. `S3BlobStore` does it with a `CopyObject` of the key onto itself with `MetadataDirective: REPLACE`, setting `Content-Type` and the user metadata `x-amz-meta-ready: 1` and `x-amz-meta-filename` (percent-encoded so Unicode names survive the ASCII-only header). `LocalBlobStore` atomically replaces the `.meta.json` sidecar (temp file plus `rename()`). An uploaded blob that was never finalized reads back as `ready: false`, and a replayed upload never replaces a finalized sidecar.
- **Object keys.** `ws-<workspaceId>/<fileId>`. One DB row maps to one blob, which avoids cross-file reference counting during deletion.

## Upload flow

Uploads use a two-step presigned direct PUT plus finalize flow so large files never pass through app server memory and hosting body-size limits do not matter.

1. **Prepare (`prepareUpload`).**
   - Web and mobile clients optionally read `width`, `height`, and a ~25-byte `thumbhash` from image files before starting.
   - Client calls `prepareUpload({ workspace, id?, filename, mimeType, sizeBytes })`.
   - Server checks workspace membership, rejects files over `MAX_FILE_SIZE_BYTES` (default 50 MB, configurable via env), inserts a `pending` row in `files`, and returns `{ fileId, uploadUrl, headers, expiresAt }`.
   - If the client supplies `id`, the server validates it is a UUID and does not already exist in the workspace.
2. **Direct PUT.**
   - Client sends bytes directly to `uploadUrl` with every header in `headers` (today `Content-Type`, plus `If-None-Match: *` on S3). The presigned signature binds `Content-Length`, `Content-Type`, and `If-None-Match`, so storage rejects mismatched or oversized uploads before finalize runs and a client that drops `If-None-Match` fails the signature check.
   - A `409` or `412` answer means the key already holds bytes, for example from an earlier PUT whose response was lost. The client goes on to finalize, which verifies the stored size and type; if finalize finds nothing, the client may PUT again.
3. **Finalize (`finalizeUpload`).**
   - Client calls `finalizeUpload({ workspace, fileId, width?, height?, thumbhash?, attachToOwner? })`.
   - Server calls `BlobStore.head(storageKey)` to confirm the blob landed and verify `sizeBytes`.
   - Server calls `BlobStore.readRange(storageKey, 0, 4095)` to sniff magic bytes from the first 4 KB. This catches spoofed types such as an HTML or SVG file uploaded as `image/png`.
   - If the file is an image and `width` or `height` were omitted (common for MCP uploads), the server parses dimensions in pure TypeScript from those same 4 KB (PNG, JPEG, WebP, GIF, AVIF) without downloading the full blob or installing native image dependencies. `thumbhash` stays optional and falls back to a sized skeleton in the UI.
   - Server calls `BlobStore.finalize(storageKey, { contentType, filename })` to write the verified type, the sanitized filename and `ready` onto the blob. This happens before the row turns ready, so a `ready` row always has a servable blob; if the write fails, the row stays `pending` and the client can finalize again.
   - Server marks `files.status = "ready"`, stores verified `mime_type`, `size_bytes`, `width`, `height`, and `thumbhash`, and creates the `file_links` row in the same transaction when `attachToOwner` is provided.

Originals are stored as-is. Because every download URL goes through `uploads.<domain>`, on-the-fly image resizing (for example `?w=400` at the edge) can be added later without changing the schema, Yjs documents, or stored blobs.

## Serving, URLs, and auth

### Two servers

| Server | Package | Origin (dev) | Origin (production) | Serves |
| --- | --- | --- | --- | --- |
| App | `apps/web` (`@knight-os/web`) | `http://app.bios.localhost:3000` | `https://app.<domain>` | The React app, Better Auth, tRPC (`files.prepareUpload`, `files.finalizeUpload`, `files.mintMediaToken`, `files.runGc`), and `POST /api/files/gc` |
| Files | `apps/files` (`@knight-os/files`) | `http://uploads.bios.localhost:3001` | `https://uploads.<domain>` | `GET /f/...`, `POST /auth/cookie`, `PUT /upload/:token` (local storage only), `GET /health` |

The split is structural. `apps/web` has no route that returns file bytes or reads the `bios_media` cookie. `apps/files` depends only on `@knight-os/core`, the stateless `@knight-os/server/files-server` entry and `zod`: it has no Better Auth session middleware, no React app and no tRPC router, and its lint config refuses those imports.

`apps/files` is also stateless. It never opens `auth.db`, `app.db` or a workspace database: after checking the token it streams `ws-<workspaceId>/<fileId>` from `BlobStore` and takes the type, filename and `ready` flag from the metadata `finalizeUpload` wrote onto the blob. A blob that is missing or not `ready` answers `404`. That means zero database queries per file request, no contention with the app server's lock on `ws-<id>.db`, and nothing to port but the blob store when the handler moves to a Worker in front of R2. Its lint config refuses `@knight-os/data`, every other `@knight-os/server` entry, `@tursodatabase/*`, `better-sqlite3` and `drizzle-orm` outside tests. Every other path on the files origin answers `404`, and a wrong method on one of its own paths answers `405`, both with `Cache-Control: no-store`.

Development uses `app.bios.localhost` and `uploads.bios.localhost` rather than bare `localhost` and `uploads.localhost`. Because `localhost` is an effective TLD on the Public Suffix List, browsers treat `localhost` and `uploads.localhost` as cross-site and reject `SameSite=Lax` cookies. Both `*.bios.localhost` hosts share the `bios.localhost` site (matching `app.<domain>` and `uploads.<domain>` in production) and resolve to loopback automatically without `/etc/hosts` edits.

`apps/files` is a plain Fetch handler (`createFilesFetchHandler`) wrapped in `node:http`. The same handler can run as a Cloudflare Worker later. Without `FILES_HOST` it listens on every IPv4 and IPv6 address, because `uploads.bios.localhost` resolves to `::1` on Linux.

`pnpm dev` starts both servers. `pnpm dev:web` and `pnpm dev:files` start one each. Both read the same `.env`, so they share the blob folder and the signing secret.

### Clean URLs without stored hostnames

SQLite and Yjs store only `fileId`. Clients derive URLs at render time from the `filesBaseUrl` that `mintMediaToken` returns:

```
<FILES_BASE_URL>/f/<workspaceId>/<fileId>/<safeFilename>
```

`FILES_BASE_URL` defaults to `http://uploads.bios.localhost:<FILES_PORT>` outside production (`FILES_PORT` defaults to `3001`). In production it is required, and the server refuses to start when it is unset or has the same origin as `APP_ORIGIN` (or `BETTER_AUTH_URL`).

Appending `<safeFilename>` gives browsers the right default name for "Save Image As...", while the server looks up the object strictly by `workspaceId` and `fileId` and names the download after the filename stored on the blob, never the one in the URL. A filename of `.` or `..` is refused. Changing hosts or switching buckets requires zero database or document migrations.

### Scoped media cookie and Bearer auth

1. Better Auth's session cookie stays host-only on the app origin. It is never widened to `.<domain>` and the files server never reads it: a request carrying only an app session cookie gets `401`.
2. On app boot, workspace switch, and periodic refresh before expiry, the client calls `mintMediaToken`. The server verifies the Better Auth session and workspace memberships through `@knight-os/auth/data-access`, then signs an HMAC-SHA256 token with `FILES_SIGNING_SECRET`:
   ```ts
   type MediaTokenPayload = {
     sub: string
     ws: string[]
     fileId?: string
     iat: number
     exp: number
   }
   ```
   Workspace tokens carry a 30-minute TTL. Single-file tokens for MCP carry `fileId` and a shorter TTL.
3. **Web.** The browser always posts the token to `POST <filesBaseUrl>/auth/cookie` with `credentials: "include"`. CORS on that route allows only `APP_ORIGIN` (default `BETTER_AUTH_URL`) with credentials; a missing or different `Origin` gets `403`. The route refuses an invalid or expired token with `401` and a single-file token with `400`, then sets a host-only `bios_media` cookie (`HttpOnly; SameSite=Lax; Path=/`, plus `Secure` on https, behind `X-Forwarded-Proto: https`, or in production). The cookie has no `Domain` attribute, so it never reaches the app origin. All `<img>`, `<video>`, `<audio>`, and file links on the files origin then authenticate automatically.
4. **Expo mobile and MCP.** Skip cookies and send `Authorization: Bearer <mediaToken>`. A Bearer header wins over a cookie, and a bad Bearer token gets `401` even when a valid cookie is present.

### Local uploads

With local storage, `prepareUpload` returns `<FILES_BASE_URL>/upload/<token>`, so the browser PUTs across origins from the app. The files server answers the preflight (`OPTIONS`) only for `APP_ORIGIN`, allowing `PUT` with `Content-Type` and `Content-Length`. A `PUT` with a different `Origin` gets `403` before anything is written; a `PUT` without an `Origin` (curl, MCP) is accepted. Responses to the app origin, including `400`, `401` and `409`, carry `Access-Control-Allow-Origin` so the client can read the status. With `S3_BUCKET` set, both methods answer `404` because uploads go straight to the bucket.

### Response headers

Every file response sets `Cache-Control: private, max-age=31536000, immutable` and `X-Content-Type-Options: nosniff`. Content type, disposition and CSP depend on the verified MIME type:

| Verified MIME type | `Content-Type` | `Content-Disposition` | `Content-Security-Policy` |
| --- | --- | --- | --- |
| Safe raster images (`png`, `jpeg`, `webp`, `gif`, `avif`) and safe audio/video (`mpeg`, `mp4`, `webm`) | the verified type | `inline` | `default-src 'none'; sandbox` |
| `application/pdf` on an isolated files origin | `application/pdf` | `inline` | `default-src 'none'; object-src 'self'` |
| `application/pdf` anywhere else | `application/octet-stream` | `attachment` | `default-src 'none'; sandbox` |
| Everything else (including `image/svg+xml`, `text/html`, `text/javascript`, `text/css`) | `application/octet-stream` | `attachment` | `default-src 'none'; sandbox` |

Serving everything outside the inline list as `application/octet-stream` keeps an uploaded script or stylesheet from being a valid `<script src>` or `<link rel="stylesheet">` target. The verified or declared type stays in `files.mime_type`, so the UI still shows it and picks icons from it.

Adding `sandbox` to a PDF response breaks Chrome's built-in PDF viewer, so an inline PDF runs unsandboxed and is only safe on an origin that holds no app session. `fileServingPolicy` therefore fails closed: it serves a PDF inline only when the caller passes `isolatedOrigin: true`, which only `apps/files` does. Any other caller gets the opaque sandboxed download. Passing `?download=1` on any file overrides `Content-Disposition` to `attachment; filename="<safeFilename>"` so download buttons work for images and PDFs too.

### Hosting portability

`apps/files` runs as its own Node process. To serve from the edge in front of R2 later, the same Fetch handler can move to a Cloudflare Worker that holds `FILES_SIGNING_SECRET` and the R2 bucket binding. Token verification is stateless HMAC. The Worker reads the same object metadata as `apps/files`: it serves nothing without `x-amz-meta-ready: 1`, and it must still apply the response header table above with `isolatedOrigin: true` (inline types only, `application/octet-stream` otherwise) rather than pass the object's `Content-Type` through, because the table, not the stored type, decides what may render.

## Production setup

Running file attachments in production takes five pieces:

1. **One private S3-compatible bucket.** Cloudflare R2 is the default recommendation (10 GB free tier, zero egress fees), though Tigris and AWS S3 work unchanged. Keep the bucket private, create an API key with Read & Write access scoped to it, and add one CORS rule so browsers can send direct presigned `PUT` requests:
   - Allowed Origin: `https://app.<yourdomain>`
   - Allowed Methods: `PUT`
   - Allowed Headers: `Content-Type`, `Content-Length`, `If-None-Match` (the upload sends `If-None-Match: *`, which is not a CORS-safelisted header, so the preflight fails without it)
   - No `GET` CORS is needed because downloads flow through `uploads.<yourdomain>`, not directly from the bucket.
2. **The files server.** Run `pnpm --filter @knight-os/files start` next to the app (it listens on `FILES_PORT`, default `3001`) with the same environment as the app server. Alternatively, deploy the Fetch handler as a Cloudflare Worker bound to the R2 bucket.
3. **One DNS record for `uploads.<yourdomain>`.** Reverse-proxy `uploads.<yourdomain>` to the files server on `:3001` (or route it to the Worker), provision TLS, and forward `X-Forwarded-Proto`. Keep `app.<yourdomain>` proxied to the app server only.
4. **Environment variables on both servers.**
   ```bash
   S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   S3_BUCKET=bios-files
   S3_REGION=auto
   S3_ACCESS_KEY_ID=...
   S3_SECRET_ACCESS_KEY=...

   FILES_SIGNING_SECRET=<random-32-byte-hex>
   # Required in production; must be a different origin from the app
   FILES_BASE_URL=https://uploads.<yourdomain>
   APP_ORIGIN=https://app.<yourdomain>
   FILES_PORT=3001
   # Optional: daily GC cron bearer secret and size cap (defaults to 50 MB)
   FILES_GC_SECRET=<random-32-byte-hex>
   MAX_FILE_SIZE_BYTES=52428800
   ```
5. **One daily cron trigger for garbage collection.** Schedule a daily `POST https://app.<yourdomain>/api/files/gc` with `Authorization: Bearer $FILES_GC_SECRET` (or call `trpc.files.runGc` as an admin) to clean abandoned 24-hour `pending` uploads and purge blobs past the 30-day Undo grace window. Uploads and downloads work without it, so it can be wired up right after launch.

Not needed in production: `sharp` or native image libraries, Redis, or an extra database.

## Editor integration (`@knight-os/editor-core` and `apps/web`)

### Schema (`packages/editor-core/src/schema.ts`)

Keep `SCHEMA_VERSION = 1` (no v1 mobile client has shipped yet). Add two atom block nodes matching the existing `drawing` block:

```ts
image: {
  group: "block",
  atom: true,
  selectable: true,
  attrs: {
    ...blockId,
    fileId: { default: null as string | null },
    caption: { default: "" },
    displayWidth: { default: null as number | null },
  },
},
file: {
  group: "block",
  atom: true,
  selectable: true,
  attrs: {
    ...blockId,
    fileId: { default: null as string | null },
    caption: { default: "" },
  },
},
```

Canonical metadata (`filename`, `mimeType`, `sizeBytes`, `width`, `height`, `thumbhash`) lives only in `files`, not duplicated in Yjs.

### Derived references (`packages/editor-core/src/mention-index.ts`)

Extend `EditorContent` and `deriveContentFromYDoc` to return `fileRefs: ContentFileRef[]` (`{ fileId: string; blockId: string | null }`) collected from `image` and `file` nodes alongside `mentions`. Document and activity content saves update `file_refs` in the same transaction as `mentions`.

### Web editor and tray UX (`apps/web`)

- **Optimistic inline uploads.** Paste, drag-and-drop, and `/image` or `/file` slash commands generate a `fileId = uuidV7()`, insert the ProseMirror node at once, and store `{ status, progress, objectUrl, error }` in a Jotai atom family while `prepareUpload`, `PUT`, and `finalizeUpload` run. The editor renders the local `objectUrl` immediately with a progress bar and swaps to the server URL once ready. Failed uploads offer retry or remove without corrupting surrounding text.
- **Image placeholders.** While a remote image loads, the block reserves its exact aspect ratio from `files.width` and `files.height` and paints the decoded `thumbhash` (or a neutral skeleton when `thumbhash` is null).
- **Drafted activity content.** The New activity form (`NewActivityForm`) holds its notes in a draft editor before the activity exists. Images and files pasted or dropped into the notes, or pasted into the title, upload right away. Creating the activity waits until every upload has finished, refuses while one has failed, and then saves the encoded draft as the activity's first content, so the file blocks and their `file_refs` arrive with it.
- **Entity attachment trays.** `activity`, `document`, `goal`, and `area` views show an attachment tray backed by `file_links` with drag-and-drop upload, reordering via `sortKey`, inline view or `?download=1` download, unlink, and soft-delete with Undo.

## Lifecycle, Undo, and garbage collection

Yjs Undo can resurrect a removed `image` or `file` block, and D21 restore can unmark a deleted document, activity, or file. Deleting blobs immediately would leave broken images after Undo.

- Soft-deleted and unreferenced blobs stay readable for a **30-day grace window**.
- A periodic GC sweep (run via scheduled task or admin cron endpoint) performs three passes per workspace:
  1. **Abandoned uploads:** delete `pending` rows older than **24 hours** and remove any partial blob from `BlobStore`.
  2. **Orphan detection:** stamp `orphaned_at = now` on `ready` files with zero active `file_links` (owner not in `deletions`) and zero active `file_refs` (source not in `deletions`). Clear `orphaned_at` if a reference returns through Undo.
  3. **Purge:** for any file whose `deletions.deleted_at` or `orphaned_at` is older than **30 days**, delete the blob from `BlobStore` and remove the `files` row and deletion marker.

## Mobile and Agent MCP parity

### Transport-free service layer

Metadata queries and mutations (`getFile`, `listFilesForOwner`, `attachFile`, `detachFile`, `reorderOwnerFiles`, `softDeleteFile`, `restoreFile`) live in `packages/data` so local SQLite clients can run them offline. Storage and token operations (`prepareUpload`, `finalizeUpload`, `mintMediaToken`, `runFileGc`) live as transport-free services in `packages/server`. tRPC routers, HTTP handlers, and `/api/mcp` call the same functions without duplicating validation or MIME sniffing.

### Expo mobile

- Synced Turso rows deliver `files`, `file_links`, `width`, `height`, and `thumbhash` offline.
- Downloaded blobs are cached on disk under `<cacheDir>/files/<fileId>` using `Authorization: Bearer <mediaToken>`.
- Offline uploads mint `fileId = uuidV7()`, save the bytes into the local cache, insert the Yjs node or `file_links` row immediately, and enqueue `prepareUpload` -> `PUT` -> `finalizeUpload` for when connectivity returns.

### Agent MCP

- **Compact document dialect.** Storing only `fileId` and `caption` in Yjs lets the MCP Markdown dialect render `<bios-image fileId="..." caption="..." />` and `<bios-file fileId="..." />` with no expiring URLs or JWTs in document text.
- **Uploads.** Agents use the same two-step `prepare_file_upload` -> `PUT` -> `finalize_file_upload` flow so binary bytes never pass through JSON-RPC payloads. The PUT must carry every header returned in `headers` exactly (including `If-None-Match: *` on S3), and treats `409`/`412` as "already stored" and goes on to finalize. `width`, `height`, and `thumbhash` are optional; the server parses image dimensions from the first 4 KB during finalize.
- **Downloads and multimodal reads.** `get_file(id, format: "url")` returns the file URL plus a short-lived, single-file-scoped `Authorization: Bearer <mediaToken>` header. `get_file(id, format: "content")` reads bytes through `BlobStore.getBytes(key, { maxBytes })` so multimodal agents can inspect screenshots, diagrams, and PDFs under a strict memory cap.
- **Attribution.** MCP requests authenticate as a real workspace member and populate `uploaded_by_user_id`.

## Suggested build order

1. **Schema and repositories (`packages/data`).** Add `files`, `file_links`, `file_refs`, `"file"` in `DELETION_KINDS`, drizzle migration, and repository/use-case functions. Integration tests for linking, reordering, soft-delete, and restore.
2. **Blob storage and upload services (`packages/server`).** Implement `BlobStore`, `LocalBlobStore`, `S3BlobStore`, 4 KB magic-byte MIME sniffer, pure-JS image header dimension parser, `prepareUpload`, `finalizeUpload`, and `mintMediaToken`. Unit tests for sniffing/dimensions and integration tests for the full upload lifecycle.
3. **HTTP serving and media auth (`apps/web`).** Add `/api/files/:workspaceId/:fileId/$`, `/api/files/auth/cookie`, dev-only `/api/files/upload/:token`, response security headers, `?download=1`, and the client media-cookie refresh hook. Integration tests covering cross-workspace rejection, spoofed MIME types, inline PDFs, and download overrides.
4. **Editor nodes and upload UX (`packages/editor-core` and `apps/web`).** Add `image` and `file` nodes, emit `fileRefs` from `deriveContentFromYDoc`, wire `file_refs` write-back, and add paste, drag-drop, `/image`, `/file`, Jotai upload state, and ThumbHash placeholders. Unit tests in `editor-core` and E2E tests in `apps/web`.
5. **Attachment trays and GC (`apps/web` and `packages/server`).** Add attachment tray UI to `activity`, `document`, `goal`, and `area`, plus the 24-hour pending and 30-day orphan/deletion GC sweep with integration tests.
