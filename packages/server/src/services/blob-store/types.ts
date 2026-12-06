import type { UtcDatetime } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError, NotFoundError } from "@knight-os/core/errors"

export type PreparePutInput = {
  key: string
  contentType: string
  contentLength: number
  expiresInSeconds: number
}

export type PreparedPut = {
  url: string
  headers: Record<string, string>
  expiresAt: UtcDatetime
}

export type BlobFinalizedMeta = { contentType: string; filename: string }

export type BlobHead = {
  sizeBytes: number
  contentType?: string
  ready?: boolean
  filename?: string
}

// Inclusive on both ends, as in an HTTP Range header.
export type ByteRange = { start: number; end: number }

// For a ranged read, sizeBytes is the length of the range, not of the whole blob.
export type BlobStream = {
  body: ReadableStream<Uint8Array>
  sizeBytes: number
  contentType?: string
  ready: boolean
  filename?: string
}

export type BlobStore = {
  preparePut: (input: PreparePutInput) => Promise<PreparedPut>
  head: (key: string) => Promise<BlobHead | null>
  readRange: (key: string, start: number, end: number) => Promise<Uint8Array | null>
  getStream: (key: string, range?: ByteRange) => Promise<BlobStream | null>
  getBytes: (key: string, options: { maxBytes: number }) => Promise<Uint8Array | null>
  // Commits the verified serving metadata; until then the blob is never served.
  finalize: (key: string, meta: BlobFinalizedMeta) => Promise<void>
  delete: (key: string) => Promise<void>
}

export class BlobTooLargeError extends BadRequestError {
  constructor(maxBytes: number) {
    super(`File is larger than ${maxBytes} bytes`)
  }
}

// A stored blob is never replaced, so verified type and dimensions always describe its bytes.
export class BlobAlreadyExistsError extends ConflictError {
  constructor() {
    super("This upload has already been stored")
  }
}

export class InvalidBlobKeyError extends BadRequestError {
  constructor() {
    super("Invalid storage key")
  }
}

export class BlobNotFoundError extends NotFoundError {
  constructor() {
    super("Stored file not found")
  }
}

export const isValidByteRange = (range: ByteRange) =>
  Number.isSafeInteger(range.start) &&
  Number.isSafeInteger(range.end) &&
  range.start >= 0 &&
  range.end >= range.start
