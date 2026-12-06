import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import {
  copyFile,
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises"
import { dirname, isAbsolute, resolve, sep } from "node:path"
import { z } from "zod"
import { resolveDataPath } from "@knight-os/auth/sqlite"
import { fromUnixSeconds } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError } from "@knight-os/core/errors"
import { resolveFilesBaseUrl } from "../files/files-origin"
import { resolveFilesSigningSecret } from "../files/media-token"
import { nowUnixSeconds, signCompactToken, verifyCompactToken } from "../files/signed-token"
import {
  BlobAlreadyExistsError,
  BlobNotFoundError,
  BlobTooLargeError,
  InvalidBlobKeyError,
  isValidByteRange,
  type BlobFinalizedMeta,
  type BlobHead,
  type BlobStore,
  type BlobStream,
  type ByteRange,
} from "./types"

export const LOCAL_UPLOAD_PATH = "/upload"

const META_SUFFIX = ".meta.json"
const TEMP_SUFFIX = ".upload"
const KEY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/
const MAX_KEY_SEGMENTS = 4

const localUploadPayloadSchema = z.object({
  key: z.string().min(1),
  contentType: z.string().min(1),
  contentLength: z.number().int().positive(),
  exp: z.number().int(),
})

export type LocalUploadPayload = z.infer<typeof localUploadPayloadSchema>

export class UploadSizeMismatchError extends BadRequestError {
  constructor() {
    super("Upload size does not match the prepared size")
  }
}

// Another PUT has placed the bytes but not yet published them; retrying settles it either way.
export class UploadInProgressError extends ConflictError {
  constructor() {
    super("Upload is already in progress")
  }
}

const blobMetaSchema = z.object({
  contentType: z.string().optional(),
  filename: z.string().optional(),
  ready: z.boolean().optional(),
})

type BlobMeta = z.infer<typeof blobMetaSchema>

export const resolveBlobPath = (dir: string, key: string) => {
  const segments = key.split("/")
  if (
    segments.length > MAX_KEY_SEGMENTS ||
    !segments.every((segment) => KEY_SEGMENT.test(segment)) ||
    key.endsWith(META_SUFFIX) ||
    key.endsWith(TEMP_SUFFIX)
  ) {
    throw new InvalidBlobKeyError()
  }
  const root = resolve(dir)
  const path = resolve(root, key)
  if (!path.startsWith(root + sep)) throw new InvalidBlobKeyError()
  return path
}

const hasCode = (error: unknown, code: string) =>
  error instanceof Error && "code" in error && error.code === code

const isMissing = (error: unknown) => hasCode(error, "ENOENT")

// Filesystems without hard links refuse link() with one of these.
const NO_HARD_LINKS = ["EPERM", "ENOTSUP", "EXDEV"] as const

// Both link() and an exclusive copy refuse an existing path, so the first upload wins and a
// replayed URL can't swap bytes.
const placeCreateOnly = async (from: string, to: string) => {
  try {
    await link(from, to)
    return
  } catch (error) {
    if (hasCode(error, "EEXIST")) throw new BlobAlreadyExistsError()
    if (!NO_HARD_LINKS.some((code) => hasCode(error, code))) throw error
  }
  try {
    await copyFile(from, to, constants.COPYFILE_EXCL)
  } catch (error) {
    if (hasCode(error, "EEXIST")) throw new BlobAlreadyExistsError()
    // The exclusive copy created the path, so a half-written one is ours to take away.
    await rm(to, { force: true })
    throw error
  }
}

const statOrNull = async (path: string) => {
  try {
    const stats = await stat(path)
    return stats.isFile() ? stats : null
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

// The metadata file is renamed into place only after the bytes are complete, so a blob counts
// as stored only once it exists; null means unpublished, whatever bytes are on disk.
const readPublishedMeta = async (path: string): Promise<BlobMeta | null> => {
  try {
    const parsed = blobMetaSchema.safeParse(
      JSON.parse(await readFile(`${path}${META_SUFFIX}`, "utf8"))
    )
    return parsed.success ? parsed.data : {}
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

const isPublished = async (path: string) =>
  (await statOrNull(`${path}${META_SUFFIX}`)) !== null

const servingMetaOf = (meta: BlobMeta) => ({
  ...(meta.contentType !== undefined && { contentType: meta.contentType }),
  ...(meta.filename !== undefined && { filename: meta.filename }),
  ready: meta.ready === true,
})

const writeMetaAtomically = async (path: string, meta: BlobMeta) => {
  const temp = `${path}${META_SUFFIX}.${randomUUID()}${TEMP_SUFFIX}`
  try {
    await writeFile(temp, JSON.stringify(meta), { flag: "wx" })
    await rename(temp, `${path}${META_SUFFIX}`)
  } finally {
    await rm(temp, { force: true })
  }
}

const STREAM_CHUNK_BYTES = 64 * 1024

const streamFile = (handle: FileHandle, start: number, end: number) => {
  let position = start
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const remaining = end - position + 1
        const buffer = new Uint8Array(Math.min(STREAM_CHUNK_BYTES, Math.max(remaining, 0)))
        const { bytesRead } =
          buffer.length === 0
            ? { bytesRead: 0 }
            : await handle.read(buffer, 0, buffer.length, position)
        if (bytesRead === 0) {
          controller.close()
          await handle.close()
          return
        }
        position += bytesRead
        controller.enqueue(buffer.subarray(0, bytesRead))
      } catch (error) {
        controller.error(error)
        await handle.close().catch(() => undefined)
      }
    },
    cancel: () => handle.close(),
  })
}

export const verifyLocalUploadToken = (
  token: string,
  secret: string = resolveFilesSigningSecret()
): LocalUploadPayload | null => {
  const parsed = localUploadPayloadSchema.safeParse(
    verifyCompactToken("local-upload", token, secret)
  )
  if (!parsed.success) return null
  if (parsed.data.exp <= nowUnixSeconds()) return null
  return parsed.data
}

async function* chunksOf(body: Uint8Array | ReadableStream<Uint8Array>) {
  if (body instanceof Uint8Array) {
    yield body
    return
  }
  const reader = body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

export const receiveLocalUpload = async (
  dir: string,
  payload: LocalUploadPayload,
  body: Uint8Array | ReadableStream<Uint8Array>
): Promise<BlobHead> => {
  const path = resolveBlobPath(dir, payload.key)
  await mkdir(dirname(path), { recursive: true })
  const suffix = `.${randomUUID()}${TEMP_SUFFIX}`
  const tempBlob = `${path}${suffix}`
  const tempMeta = `${path}${META_SUFFIX}${suffix}`
  let placedBlob = false

  try {
    const handle = await open(tempBlob, "wx")
    let written = 0
    try {
      for await (const chunk of chunksOf(body)) {
        written += chunk.length
        if (written > payload.contentLength) throw new UploadSizeMismatchError()
        await handle.write(chunk)
      }
    } finally {
      await handle.close()
    }
    if (written !== payload.contentLength) throw new UploadSizeMismatchError()

    const meta: BlobMeta = { contentType: payload.contentType, ready: false }
    await writeFile(tempMeta, JSON.stringify(meta), { flag: "wx" })
    try {
      await placeCreateOnly(tempBlob, path)
    } catch (error) {
      if (error instanceof BlobAlreadyExistsError && !(await isPublished(path))) {
        throw new UploadInProgressError()
      }
      throw error
    }
    placedBlob = true
    // Only the writer that placed the bytes gets here, so any metadata it replaces is a leftover
    // whose blob is gone, and the new bytes must start unready.
    await rename(tempMeta, `${path}${META_SUFFIX}`)
  } catch (error) {
    // Bytes placed without their metadata would read as an upload in progress forever, refusing
    // every retry; taking them back lets the next PUT start over.
    if (placedBlob) await rm(path, { force: true })
    throw error
  } finally {
    await rm(tempBlob, { force: true })
    await rm(tempMeta, { force: true })
  }

  return { sizeBytes: payload.contentLength, contentType: payload.contentType, ready: false }
}

export type LocalBlobStoreOptions = {
  dir?: string
  secret?: string
  uploadBaseUrl?: string
}

export const resolveBlobsDir = (env: { BLOBS_DIR?: string } = process.env) =>
  resolveDataPath(env.BLOBS_DIR?.trim() || "data/blobs")

export const createLocalBlobStore = (
  options: LocalBlobStoreOptions = {}
): BlobStore & { dir: string } => {
  const dir = options.dir ?? resolveBlobsDir()
  if (!isAbsolute(dir)) throw new Error(`BLOBS_DIR must resolve to an absolute path: ${dir}`)
  const uploadPrefix = () =>
    `${(options.uploadBaseUrl ?? resolveFilesBaseUrl()).replace(/\/+$/, "")}${LOCAL_UPLOAD_PATH}`
  const secret = () => options.secret ?? resolveFilesSigningSecret()

  return {
    dir,

    preparePut: async ({ key, contentType, contentLength, expiresInSeconds }) => {
      resolveBlobPath(dir, key)
      const exp = nowUnixSeconds() + expiresInSeconds
      const payload: LocalUploadPayload = { key, contentType, contentLength, exp }
      const token = signCompactToken("local-upload", payload, secret())
      return {
        url: `${uploadPrefix()}/${token}`,
        headers: { "content-type": contentType },
        expiresAt: fromUnixSeconds(exp),
      }
    },

    head: async (key) => {
      const path = resolveBlobPath(dir, key)
      const meta = await readPublishedMeta(path)
      if (!meta) return null
      const stats = await statOrNull(path)
      if (!stats) return null
      return { sizeBytes: stats.size, ...servingMetaOf(meta) }
    },

    readRange: async (key, start, end) => {
      const path = resolveBlobPath(dir, key)
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
        throw new BadRequestError("Invalid byte range")
      }
      if (!(await isPublished(path))) return null
      let handle
      try {
        handle = await open(path, "r")
      } catch (error) {
        if (isMissing(error)) return null
        throw error
      }
      try {
        const { size } = await handle.stat()
        if (start >= size) return null
        const length = Math.min(end, size - 1) - start + 1
        const buffer = new Uint8Array(length)
        const { bytesRead } = await handle.read(buffer, 0, length, start)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },

    getStream: async (key, range?: ByteRange): Promise<BlobStream | null> => {
      const path = resolveBlobPath(dir, key)
      if (range !== undefined && !isValidByteRange(range)) {
        throw new BadRequestError("Invalid byte range")
      }
      const meta = await readPublishedMeta(path)
      if (!meta) return null
      let handle
      try {
        handle = await open(path, "r")
      } catch (error) {
        if (isMissing(error)) return null
        throw error
      }
      try {
        const { size } = await handle.stat()
        if (range !== undefined && range.start >= size) {
          await handle.close()
          return null
        }
        const start = range?.start ?? 0
        const end = range === undefined ? size - 1 : Math.min(range.end, size - 1)
        return {
          body: streamFile(handle, start, end),
          sizeBytes: Math.max(0, end - start + 1),
          ...servingMetaOf(meta),
        }
      } catch (error) {
        await handle.close()
        throw error
      }
    },

    getBytes: async (key, { maxBytes }) => {
      const path = resolveBlobPath(dir, key)
      if (!(await isPublished(path))) return null
      const stats = await statOrNull(path)
      if (!stats) return null
      if (stats.size > maxBytes) throw new BlobTooLargeError(maxBytes)
      try {
        const bytes = await readFile(path)
        if (bytes.length > maxBytes) throw new BlobTooLargeError(maxBytes)
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length)
      } catch (error) {
        if (isMissing(error)) return null
        throw error
      }
    },

    finalize: async (key, { contentType, filename }: BlobFinalizedMeta) => {
      const path = resolveBlobPath(dir, key)
      if (!(await readPublishedMeta(path)) || !(await statOrNull(path))) {
        throw new BlobNotFoundError()
      }
      await writeMetaAtomically(path, { contentType, filename, ready: true })
    },

    delete: async (key) => {
      const path = resolveBlobPath(dir, key)
      // Metadata first: a crash in between leaves unpublished bytes, never a stale ready sidecar.
      await rm(`${path}${META_SUFFIX}`, { force: true })
      await rm(path, { force: true })
    },
  }
}
