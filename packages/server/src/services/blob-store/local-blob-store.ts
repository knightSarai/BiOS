import { randomUUID } from "node:crypto"
import {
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
import { BadRequestError } from "@knight-os/core/errors"
import { resolveFilesBaseUrl } from "../files/files-origin"
import { resolveFilesSigningSecret } from "../files/media-token"
import { nowUnixSeconds, signCompactToken, verifyCompactToken } from "../files/signed-token"
import {
  BlobAlreadyExistsError,
  BlobNotFoundError,
  BlobTooLargeError,
  InvalidBlobKeyError,
  type BlobFinalizedMeta,
  type BlobHead,
  type BlobStore,
  type BlobStream,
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

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT"

const isAlreadyExisting = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "EEXIST"

const statOrNull = async (path: string) => {
  try {
    const stats = await stat(path)
    return stats.isFile() ? stats : null
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

const readMeta = async (path: string): Promise<BlobMeta> => {
  try {
    const parsed = blobMetaSchema.safeParse(
      JSON.parse(await readFile(`${path}${META_SUFFIX}`, "utf8"))
    )
    return parsed.success ? parsed.data : {}
  } catch (error) {
    if (isMissing(error)) return {}
    throw error
  }
}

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

const streamFile = (handle: FileHandle) => {
  let position = 0
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        const buffer = new Uint8Array(STREAM_CHUNK_BYTES)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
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
    // link() fails with EEXIST atomically, unlike rename(), so a finalized blob is never replaced.
    try {
      await link(tempBlob, path)
    } catch (error) {
      if (isAlreadyExisting(error)) throw new BlobAlreadyExistsError()
      throw error
    }
    // Only the writer that won the link reaches the sidecar, and it never replaces a finalized one.
    try {
      await link(tempMeta, `${path}${META_SUFFIX}`)
    } catch (error) {
      if (!isAlreadyExisting(error)) throw error
    }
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
      const stats = await statOrNull(path)
      if (!stats) return null
      return { sizeBytes: stats.size, ...servingMetaOf(await readMeta(path)) }
    },

    readRange: async (key, start, end) => {
      const path = resolveBlobPath(dir, key)
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
        throw new BadRequestError("Invalid byte range")
      }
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

    getStream: async (key): Promise<BlobStream | null> => {
      const path = resolveBlobPath(dir, key)
      let handle
      try {
        handle = await open(path, "r")
      } catch (error) {
        if (isMissing(error)) return null
        throw error
      }
      try {
        const { size } = await handle.stat()
        const meta = await readMeta(path)
        return { body: streamFile(handle), sizeBytes: size, ...servingMetaOf(meta) }
      } catch (error) {
        await handle.close()
        throw error
      }
    },

    getBytes: async (key, { maxBytes }) => {
      const path = resolveBlobPath(dir, key)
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
      if (!(await statOrNull(path))) throw new BlobNotFoundError()
      await writeMetaAtomically(path, { contentType, filename, ready: true })
    },

    delete: async (key) => {
      const path = resolveBlobPath(dir, key)
      // Sidecar first: a crash in between leaves an unservable blob, never a stale ready sidecar.
      await rm(`${path}${META_SUFFIX}`, { force: true })
      await rm(path, { force: true })
    },
  }
}
