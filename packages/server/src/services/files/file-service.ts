import { listUserWorkspaces } from "@knight-os/auth/data-access"
import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError, NotFoundError } from "@knight-os/core/errors"
import {
  createUseCaseContext,
  fileOwnerKeyOf,
  fileStorageKey,
  isValidUuid,
  isWorkspaceStorageKey,
  keyBetween,
  sanitizeFilename,
  UPLOAD_URL_TTL_SECONDS,
  uuidV7,
  type FileOwner,
  type FileRow,
  type Repos,
  type UseCaseContext,
} from "@knight-os/data"
import type { WorkspaceRegistry } from "#db/workspace-registry"
import type { BlobStore } from "../blob-store/types"
import { logger } from "../logger"
import {
  DEFAULT_MEDIA_TOKEN_TTL_SECONDS,
  resolveFilesSigningSecret,
  signMediaToken,
} from "./media-token"
import { resolveFilesBaseUrl } from "./files-origin"
import {
  MAX_IMAGE_DIMENSION,
  normalizeMimeType,
  OCTET_STREAM,
  readImageDimensions,
  sniffMimeFromBytes,
  SNIFF_BYTES,
  type ImageDimensions,
} from "./mime-and-dimensions"

export const DEFAULT_MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024
export { UPLOAD_URL_TTL_SECONDS }
export const SINGLE_FILE_MEDIA_TOKEN_TTL_SECONDS = 5 * 60
export const MAX_THUMBHASH_LENGTH = 256
export const DEFAULT_PENDING_MAX_AGE_HOURS = 24
export const DEFAULT_GC_GRACE_DAYS = 30

const HOUR_SECONDS = 60 * 60
const DAY_SECONDS = 24 * HOUR_SECONDS
const THUMBHASH_PATTERN = /^[A-Za-z0-9+/_-]+={0,2}$/

export type FileServiceDeps = {
  registry: Pick<WorkspaceRegistry, "acquire">
  blobStore: BlobStore
  maxFileSizeBytes?: number
}

export const resolveMaxFileSizeBytes = (
  env: { MAX_FILE_SIZE_BYTES?: string } = process.env
) => {
  const raw = env.MAX_FILE_SIZE_BYTES?.trim()
  if (!raw) return DEFAULT_MAX_FILE_SIZE_BYTES
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`MAX_FILE_SIZE_BYTES must be a positive integer: ${raw}`)
  }
  return parsed
}

const withWorkspace = async <T>(
  registry: FileServiceDeps["registry"],
  workspaceId: string,
  fn: (ctx: UseCaseContext) => Promise<T>
) => {
  const { database, release } = await registry.acquire(workspaceId)
  try {
    return await fn(
      createUseCaseContext({
        workspaceId,
        db: database.db,
        withTransaction: database.withTransaction,
      })
    )
  } finally {
    release()
  }
}

export class FileNotFoundError extends NotFoundError {
  constructor() {
    super("File not found")
  }
}

export class FileIdTakenError extends ConflictError {
  constructor() {
    super("A file with this id already exists")
  }
}

// Drivers wrap SQLite errors differently, so the constraint code is looked for down the cause chain.
const isConstraintViolation = (error: unknown) => {
  const seen = new Set<object>()
  let current: unknown = error
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    const { code, message } = current as { code?: unknown; message?: unknown }
    if (typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT")) return true
    if (typeof message === "string" && /UNIQUE constraint failed/i.test(message)) return true
    seen.add(current)
    current = (current as { cause?: unknown }).cause
  }
  return false
}

type PrepareUploadInput = {
  workspaceId: string
  userId: string
  id?: string
  filename: string
  mimeType: string
  sizeBytes: number
}

// A retry after a lost response asks for the same id again; the same uploader with the same
// size gets a fresh URL for the row it already holds, anyone else gets a conflict.
const isRetryOf = (row: FileRow, input: PrepareUploadInput, live: boolean) =>
  live &&
  row.status === "pending" &&
  row.uploadedByUserId === input.userId &&
  row.sizeBytes === input.sizeBytes &&
  isWorkspaceStorageKey(input.workspaceId, row.storageKey)

export const prepareUpload = (deps: FileServiceDeps, input: PrepareUploadInput) =>
  withWorkspace(deps.registry, input.workspaceId, async (ctx) => {
    const maxFileSizeBytes = deps.maxFileSizeBytes ?? resolveMaxFileSizeBytes()
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1) {
      throw new BadRequestError("File is empty")
    }
    if (input.sizeBytes > maxFileSizeBytes) {
      throw new BadRequestError(`File is larger than ${maxFileSizeBytes} bytes`)
    }
    const requestedId = input.id?.toLowerCase()
    if (requestedId !== undefined && !isValidUuid(requestedId)) {
      throw new BadRequestError("File id must be a UUID")
    }

    const fileId = requestedId ?? uuidV7()
    const filename = sanitizeFilename(input.filename)
    const mimeType = normalizeMimeType(input.mimeType) ?? OCTET_STREAM
    const current = parseUtc(now())

    const row = await ctx.withTransaction(async (repos) => {
      if (!(await repos.files.existsIncludingDeleted(fileId))) {
        return repos.files.insert({
          id: fileId,
          storageKey: fileStorageKey(input.workspaceId, fileId),
          filename,
          mimeType,
          sizeBytes: input.sizeBytes,
          status: "pending",
          uploadedByUserId: input.userId,
          createdAt: current,
          updatedAt: current,
        })
      }
      const existing = await repos.files.byIdIncludingDeleted(fileId)
      const live = (await repos.files.byId(fileId)) !== null
      if (!existing || !isRetryOf(existing, input, live)) throw new FileIdTakenError()
      const refreshed = await repos.files.refreshPending(fileId, {
        filename,
        mimeType,
        updatedAt: current,
      })
      if (!refreshed) throw new FileIdTakenError()
      return refreshed
    }).catch((error: unknown) => {
      if (isConstraintViolation(error)) throw new FileIdTakenError()
      throw error
    })

    const prepared = await deps.blobStore.preparePut({
      key: row.storageKey,
      contentType: row.mimeType,
      contentLength: row.sizeBytes,
      expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    })

    return {
      fileId: row.id,
      storageKey: row.storageKey,
      uploadUrl: prepared.url,
      method: "PUT" as const,
      headers: prepared.headers,
      expiresAt: prepared.expiresAt,
    }
  })

const isDimension = (value: number | undefined): value is number =>
  value !== undefined &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= MAX_IMAGE_DIMENSION

const isHeaderSide = (value: number) => Number.isInteger(value) && value >= 1

const resolveDimensions = (
  mimeType: string,
  bytes: Uint8Array,
  client: { width?: number; height?: number }
): ImageDimensions | null => {
  const hasClientWidth = client.width !== undefined
  const hasClientHeight = client.height !== undefined
  if (
    (hasClientWidth && !isDimension(client.width)) ||
    (hasClientHeight && !isDimension(client.height))
  ) {
    throw new BadRequestError(`Width and height must be integers from 1 to ${MAX_IMAGE_DIMENSION}`)
  }
  const visual = mimeType.startsWith("image/") || mimeType.startsWith("video/")
  if (!visual) return null
  // The header is what browsers will decode, so it wins over whatever the client measured. Sides
  // past MAX_IMAGE_DIMENSION are kept as declared so the client can refuse to decode them inline.
  const declared = readImageDimensions(bytes, mimeType)
  if (declared && isHeaderSide(declared.width) && isHeaderSide(declared.height)) return declared
  if (isDimension(client.width) && isDimension(client.height)) {
    return { width: client.width, height: client.height }
  }
  return null
}

const validateThumbhash = (thumbhash: string | undefined) => {
  if (thumbhash === undefined) return null
  if (thumbhash.length > MAX_THUMBHASH_LENGTH || !THUMBHASH_PATTERN.test(thumbhash)) {
    throw new BadRequestError("Invalid thumbhash")
  }
  return thumbhash
}

// A missing or deleted owner keeps the finalized file and reports attached: false, so the
// uploaded bytes survive for a retry against a live owner. A link that already exists counts as
// attached, so a retry after a lost response reads the same as the first finalize.
const attachInTransaction = async (repos: Repos, fileId: string, owner: FileOwner) => {
  const ownerKey = fileOwnerKeyOf(owner)
  if (!(await repos.files.isLiveOwner(ownerKey))) return false
  const sortKey = keyBetween(await repos.fileLinks.lastSortKey(ownerKey), null)
  await repos.fileLinks.attach(fileId, ownerKey, sortKey, parseUtc(now()))
  await repos.files.clearOrphanedAt([fileId])
  return true
}

export type FinalizeUploadResult = { file: FileRow; attached: boolean }

export const finalizeUpload = (
  deps: FileServiceDeps,
  input: {
    workspaceId: string
    fileId: string
    width?: number
    height?: number
    thumbhash?: string
    attachToOwner?: FileOwner
  }
): Promise<FinalizeUploadResult> =>
  withWorkspace(deps.registry, input.workspaceId, async (ctx) => {
    const maxFileSizeBytes = deps.maxFileSizeBytes ?? resolveMaxFileSizeBytes()
    const { attachToOwner } = input
    const row = await ctx.repos.files.byId(input.fileId)
    if (!row || !isWorkspaceStorageKey(input.workspaceId, row.storageKey)) {
      throw new FileNotFoundError()
    }

    if (row.status === "ready") {
      return ctx.withTransaction(async (repos) => {
        // GC may have claimed the row since the read above.
        const file = await repos.files.byIdReadyForKey(row.id, row.storageKey, row.createdAt)
        if (!file) throw new FileNotFoundError()
        return {
          file,
          attached: attachToOwner ? await attachInTransaction(repos, file.id, attachToOwner) : false,
        }
      })
    }

    const head = await deps.blobStore.head(row.storageKey)
    if (!head) throw new BadRequestError("The upload has not arrived yet")
    if (head.sizeBytes <= 0 || head.sizeBytes > maxFileSizeBytes) {
      throw new BadRequestError("Uploaded file size is out of range")
    }
    if (head.sizeBytes !== row.sizeBytes) {
      throw new BadRequestError("Uploaded file size does not match the prepared size")
    }

    const bytes =
      (await deps.blobStore.readRange(
        row.storageKey,
        0,
        Math.min(SNIFF_BYTES, head.sizeBytes) - 1
      )) ?? new Uint8Array()
    const mimeType = sniffMimeFromBytes(bytes, row.mimeType)
    const dimensions = resolveDimensions(mimeType, bytes, input)
    const thumbhash = validateThumbhash(input.thumbhash)

    // Serving metadata lands on the blob before the row turns ready, so the files server never sees a ready row it cannot serve.
    await deps.blobStore.finalize(row.storageKey, { contentType: mimeType, filename: row.filename })

    return ctx.withTransaction(async (repos) => {
      const ready = await repos.files.markReady(
        row.id,
        row.storageKey,
        {
          mimeType,
          sizeBytes: head.sizeBytes,
          width: dimensions?.width ?? null,
          height: dimensions?.height ?? null,
          thumbhash,
          updatedAt: parseUtc(now()),
        },
        row.createdAt
      )
      // A concurrent finalize may have won the race; its result stands.
      const file = ready ?? (await repos.files.byIdReadyForKey(row.id, row.storageKey, row.createdAt))
      if (!file) throw new FileNotFoundError()
      return {
        file,
        attached: attachToOwner ? await attachInTransaction(repos, file.id, attachToOwner) : false,
      }
    })
  })

export const mintMediaTokenForUser = async (
  deps: { secret?: string; filesBaseUrl?: string },
  input: { userId: string; workspaceId?: string; fileId?: string; ttlSeconds?: number }
) => {
  if (input.fileId !== undefined && input.workspaceId === undefined) {
    throw new BadRequestError("A single-file token needs its workspace")
  }
  const memberships = await listUserWorkspaces(input.userId)
  const workspaceIds = memberships.map((membership) => membership.id)
  if (input.workspaceId !== undefined && !workspaceIds.includes(input.workspaceId)) {
    throw new NotFoundError("Workspace not found")
  }

  const maxTtl =
    input.fileId === undefined
      ? DEFAULT_MEDIA_TOKEN_TTL_SECONDS
      : SINGLE_FILE_MEDIA_TOKEN_TTL_SECONDS
  const ttlSeconds = Math.min(input.ttlSeconds ?? maxTtl, maxTtl)
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new BadRequestError("Token lifetime must be a positive whole number of seconds")
  }

  const { token, expiresAt } = signMediaToken(
    {
      sub: input.userId,
      ws: input.workspaceId === undefined ? workspaceIds : [input.workspaceId],
      ...(input.fileId !== undefined && { fileId: input.fileId }),
      ttlSeconds,
    },
    deps.secret ?? resolveFilesSigningSecret()
  )
  return {
    token,
    expiresAt,
    filesBaseUrl: deps.filesBaseUrl ?? resolveFilesBaseUrl(),
  }
}

export const GC_BATCH_SIZE = 100

export type WorkspaceFileGcResult = {
  workspaceId: string
  expiredPendingPurged: number
  orphansMarked: number
  orphansCleared: number
  filesPurged: number
  purgeFailures: number
}

// Claimed rows are already invisible, so a blob delete that fails leaves its row purging and
// the next run retries it; nothing live ever points at a deleted blob.
const drainPurging = async (
  ctx: UseCaseContext,
  blobStore: BlobStore,
  workspaceId: string,
  expiredPendingIds: ReadonlySet<string>
) => {
  const totals = { expiredPendingPurged: 0, filesPurged: 0, purgeFailures: 0 }
  let afterId: string | null = null
  while (true) {
    const batch = await ctx.repos.files.listPurging(afterId, GC_BATCH_SIZE)
    if (batch.length === 0) return totals
    afterId = batch.at(-1)!.id

    const deleted: FileRow[] = []
    for (const row of batch) {
      if (!isWorkspaceStorageKey(workspaceId, row.storageKey)) {
        logger.warn(
          { workspaceId, fileId: row.id },
          "File row points outside its workspace; dropping the row and keeping the blob"
        )
        deleted.push(row)
        continue
      }
      try {
        await blobStore.delete(row.storageKey)
        deleted.push(row)
      } catch (error) {
        totals.purgeFailures += 1
        logger.warn({ workspaceId, fileId: row.id, err: error }, "File blob delete failed")
      }
    }
    if (deleted.length === 0) continue

    // Links and refs go only for rows this run actually removed: a stale run whose row was
    // already purged and recreated under the same id must leave the new row's links alone.
    const removed = await ctx.withTransaction(async (repos) => {
      const ids = await repos.files.hardDeletePurging(deleted)
      await repos.fileLinks.deleteAllForFiles(ids)
      await repos.fileRefs.deleteAllForFiles(ids)
      return ids
    })
    for (const id of removed) {
      if (expiredPendingIds.has(id)) totals.expiredPendingPurged += 1
      else totals.filesPurged += 1
    }
  }
}

const claimInBatches = async (claim: () => Promise<string[]>) => {
  const claimed: string[] = []
  while (true) {
    const batch = await claim()
    claimed.push(...batch)
    if (batch.length < GC_BATCH_SIZE) return claimed
  }
}

const sweepWorkspaceFiles = (
  deps: Pick<FileServiceDeps, "registry" | "blobStore">,
  input: { workspaceId: string; pendingMaxAgeHours?: number; graceDays?: number }
): Promise<WorkspaceFileGcResult> =>
  withWorkspace(deps.registry, input.workspaceId, async (ctx) => {
    const current = parseUtc(now())
    const pendingCutoff = addSeconds(
      current,
      -(input.pendingMaxAgeHours ?? DEFAULT_PENDING_MAX_AGE_HOURS) * HOUR_SECONDS
    )
    const graceCutoff = addSeconds(
      current,
      -(input.graceDays ?? DEFAULT_GC_GRACE_DAYS) * DAY_SECONDS
    )

    const expiredPendingIds = new Set(
      await claimInBatches(() =>
        ctx.withTransaction((repos) =>
          repos.files.claimExpiredPending(pendingCutoff, current, GC_BATCH_SIZE)
        )
      )
    )
    const { orphansCleared, orphansMarked } = await ctx.withTransaction(async (repos) => ({
      orphansCleared: await repos.files.clearReferencedOrphans(),
      orphansMarked: await repos.files.markUnreferencedOrphans(current),
    }))
    await claimInBatches(() =>
      ctx.withTransaction((repos) =>
        repos.files.claimPurgeable(graceCutoff, current, GC_BATCH_SIZE)
      )
    )

    const drained = await drainPurging(ctx, deps.blobStore, input.workspaceId, expiredPendingIds)

    return {
      workspaceId: input.workspaceId,
      orphansMarked,
      orphansCleared,
      ...drained,
    }
  })

const gcQueues = new WeakMap<FileServiceDeps["registry"], Map<string, Promise<void>>>()

// One queue per registry and workspace keeps this process's runs from overlapping. Runs in
// different processes only stay safe for rows: hardDeletePurging matches the claim, but the blob
// key is derived from the file id, so such a run could still delete a reused id's new blob.
const serializeWorkspaceGc = <T>(
  registry: FileServiceDeps["registry"],
  workspaceId: string,
  run: () => Promise<T>
): Promise<T> => {
  const queue = gcQueues.get(registry) ?? new Map<string, Promise<void>>()
  gcQueues.set(registry, queue)
  const current = (queue.get(workspaceId) ?? Promise.resolve()).then(run)
  const settled = current.then(
    () => undefined,
    () => undefined
  )
  queue.set(workspaceId, settled)
  void settled.then(() => {
    if (queue.get(workspaceId) === settled) queue.delete(workspaceId)
  })
  return current
}

export const runWorkspaceFileGc = (
  deps: Pick<FileServiceDeps, "registry" | "blobStore">,
  input: { workspaceId: string; pendingMaxAgeHours?: number; graceDays?: number }
): Promise<WorkspaceFileGcResult> =>
  serializeWorkspaceGc(deps.registry, input.workspaceId, () => sweepWorkspaceFiles(deps, input))
