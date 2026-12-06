import { listUserWorkspaces } from "@knight-os/auth/data-access"
import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError, NotFoundError } from "@knight-os/core/errors"
import {
  createUseCaseContext,
  fileOwnerKeyOf,
  fileStorageKey,
  isValidUuid,
  keyBetween,
  sanitizeFilename,
  uuidV7,
  type FileOwner,
  type FileRow,
  type Repos,
  type UseCaseContext,
} from "@knight-os/data"
import type { WorkspaceRegistry } from "#db/workspace-registry"
import type { BlobStore } from "../blob-store/types"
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
  parseImageDimensions,
  sniffMimeFromBytes,
  SNIFF_BYTES,
  type ImageDimensions,
} from "./mime-and-dimensions"

export const DEFAULT_MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024
export const UPLOAD_URL_TTL_SECONDS = 15 * 60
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

export const prepareUpload = (
  deps: FileServiceDeps,
  input: {
    workspaceId: string
    userId: string
    id?: string
    filename: string
    mimeType: string
    sizeBytes: number
  }
) =>
  withWorkspace(deps.registry, input.workspaceId, async (ctx) => {
    const maxFileSizeBytes = deps.maxFileSizeBytes ?? resolveMaxFileSizeBytes()
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1) {
      throw new BadRequestError("File is empty")
    }
    if (input.sizeBytes > maxFileSizeBytes) {
      throw new BadRequestError(`File is larger than ${maxFileSizeBytes} bytes`)
    }
    const requestedId = input.id?.toLowerCase()
    if (requestedId !== undefined) {
      if (!isValidUuid(requestedId)) throw new BadRequestError("File id must be a UUID")
      if (await ctx.repos.files.existsIncludingDeleted(requestedId)) throw new FileIdTakenError()
    }

    const fileId = requestedId ?? uuidV7()
    const storageKey = fileStorageKey(input.workspaceId, fileId)
    const mimeType = normalizeMimeType(input.mimeType) ?? OCTET_STREAM
    const createdAt = parseUtc(now())

    await ctx.repos.files.insert({
      id: fileId,
      storageKey,
      filename: sanitizeFilename(input.filename),
      mimeType,
      sizeBytes: input.sizeBytes,
      status: "pending",
      uploadedByUserId: input.userId,
      createdAt,
      updatedAt: createdAt,
    })

    const prepared = await deps.blobStore.preparePut({
      key: storageKey,
      contentType: mimeType,
      contentLength: input.sizeBytes,
      expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    })

    return {
      fileId,
      storageKey,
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
  if (isDimension(client.width) && isDimension(client.height)) {
    return { width: client.width, height: client.height }
  }
  return parseImageDimensions(bytes, mimeType)
}

const validateThumbhash = (thumbhash: string | undefined) => {
  if (thumbhash === undefined) return null
  if (thumbhash.length > MAX_THUMBHASH_LENGTH || !THUMBHASH_PATTERN.test(thumbhash)) {
    throw new BadRequestError("Invalid thumbhash")
  }
  return thumbhash
}

const attachInTransaction = async (repos: Repos, fileId: string, owner: FileOwner) => {
  const ownerKey = fileOwnerKeyOf(owner)
  const sortKey = keyBetween(await repos.fileLinks.lastSortKey(ownerKey), null)
  const attached = await repos.fileLinks.attach(fileId, ownerKey, sortKey, parseUtc(now()))
  await repos.files.clearOrphanedAt([fileId])
  return attached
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
    if (!row) throw new FileNotFoundError()

    const finishReady = (file: FileRow) =>
      ctx.withTransaction(async (repos) => ({
        file,
        attached: attachToOwner ? await attachInTransaction(repos, file.id, attachToOwner) : false,
      }))

    if (row.status === "ready") return finishReady(row)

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
      const ready = await repos.files.markReady(row.id, {
        mimeType,
        sizeBytes: head.sizeBytes,
        width: dimensions?.width ?? null,
        height: dimensions?.height ?? null,
        thumbhash,
        updatedAt: parseUtc(now()),
      })
      // A concurrent finalize may have won the race; its result stands.
      const file = ready ?? (await repos.files.byIdReady(row.id))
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

export type WorkspaceFileGcResult = {
  workspaceId: string
  expiredPendingPurged: number
  orphansMarked: number
  orphansCleared: number
  filesPurged: number
}

const deleteBlobs = async (blobStore: BlobStore, rows: readonly FileRow[]) => {
  for (const row of rows) await blobStore.delete(row.storageKey)
}

export const runWorkspaceFileGc = (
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

    const expiredPending = await ctx.repos.files.listExpiredPending(pendingCutoff)
    await deleteBlobs(deps.blobStore, expiredPending)
    const expiredPendingPurged = await ctx.repos.files.hardDelete(
      expiredPending.map((row) => row.id)
    )

    const referencedOrphans = await ctx.repos.files.listReferencedOrphans()
    const orphansCleared = await ctx.repos.files.clearOrphanedAt(
      referencedOrphans.map((row) => row.id)
    )
    const unreferenced = await ctx.repos.files.listUnreferencedReady()
    const orphansMarked = await ctx.repos.files.setOrphanedAt(
      unreferenced.map((row) => row.id),
      current
    )

    const purgeable = await ctx.repos.files.listPurgeable(graceCutoff)
    await deleteBlobs(deps.blobStore, purgeable)
    const purgeIds = purgeable.map((row) => row.id)
    const filesPurged = await ctx.withTransaction(async (repos) => {
      await repos.fileLinks.deleteAllForFiles(purgeIds)
      await repos.fileRefs.deleteAllForFiles(purgeIds)
      return repos.files.hardDelete(purgeIds)
    })

    return {
      workspaceId: input.workspaceId,
      expiredPendingPurged,
      orphansMarked,
      orphansCleared,
      filesPurged,
    }
  })
