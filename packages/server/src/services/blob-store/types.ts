import type { UtcDatetime } from "@knight-os/core/datetime"
import { BadRequestError, ConflictError } from "@knight-os/core/errors"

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

export type BlobHead = { sizeBytes: number; contentType?: string }

export type BlobStream = {
  body: ReadableStream<Uint8Array>
  sizeBytes: number
  contentType?: string
}

export type BlobStore = {
  preparePut: (input: PreparePutInput) => Promise<PreparedPut>
  head: (key: string) => Promise<BlobHead | null>
  readRange: (key: string, start: number, end: number) => Promise<Uint8Array | null>
  getStream: (key: string) => Promise<BlobStream | null>
  getBytes: (key: string, options: { maxBytes: number }) => Promise<Uint8Array | null>
  delete: (key: string) => Promise<void>
}

export class BlobTooLargeError extends BadRequestError {
  constructor(maxBytes: number) {
    super(`File is larger than ${maxBytes} bytes`)
  }
}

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
