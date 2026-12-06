import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import { addSeconds, now, parseUtc } from "@knight-os/core/datetime"
import { BadRequestError } from "@knight-os/core/errors"
import { readCapped } from "./read-capped"
import {
  BlobNotFoundError,
  BlobTooLargeError,
  isValidByteRange,
  type BlobFinalizedMeta,
  type BlobStore,
  type BlobStream,
  type ByteRange,
} from "./types"

export type S3BlobStoreOptions = {
  bucket: string
  region: string
  endpoint?: string
  accessKeyId: string
  secretAccessKey: string
  forcePathStyle?: boolean
  client?: S3Client
}

const isMissingObject = (error: unknown) =>
  error instanceof S3ServiceException &&
  (error.$metadata.httpStatusCode === 404 ||
    error.name === "NotFound" ||
    error.name === "NoSuchKey")

const isUnsatisfiableRange = (error: unknown) =>
  error instanceof S3ServiceException &&
  (error.$metadata.httpStatusCode === 416 || error.name === "InvalidRange")

export const createS3Client = (options: Omit<S3BlobStoreOptions, "bucket" | "client">) =>
  new S3Client({
    region: options.region,
    ...(options.endpoint !== undefined && { endpoint: options.endpoint }),
    forcePathStyle: options.forcePathStyle ?? options.endpoint !== undefined,
    credentials: {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
    },
    // R2 and other S3-compatible stores reject presigned PUTs that carry SDK-added CRC32 checksums.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  })

const READY_FLAG = "1"

const decodeFilename = (raw: string | undefined) => {
  if (raw === undefined) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

// User metadata travels as HTTP headers, so the filename is percent-encoded to stay ASCII.
const servingMetaOf = (output: {
  ContentType?: string | undefined
  Metadata?: Record<string, string> | undefined
}) => {
  const filename = decodeFilename(output.Metadata?.filename)
  return {
    ...(output.ContentType !== undefined && { contentType: output.ContentType }),
    ...(filename !== undefined && { filename }),
    ready: output.Metadata?.ready === READY_FLAG,
  }
}

const copySourceOf = (bucket: string, key: string) =>
  `${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`

const finalizeCommandInput = (
  bucket: string,
  key: string,
  { contentType, filename }: BlobFinalizedMeta
) => ({
  Bucket: bucket,
  Key: key,
  CopySource: copySourceOf(bucket, key),
  MetadataDirective: "REPLACE" as const,
  ContentType: contentType,
  Metadata: { ready: READY_FLAG, filename: encodeURIComponent(filename) },
})

export const createS3BlobStore = (options: S3BlobStoreOptions): BlobStore => {
  const client = options.client ?? createS3Client(options)
  const Bucket = options.bucket

  const getObject = async (key: string, range?: string) => {
    try {
      return await client.send(
        new GetObjectCommand({ Bucket, Key: key, ...(range !== undefined && { Range: range }) })
      )
    } catch (error) {
      if (isMissingObject(error) || isUnsatisfiableRange(error)) return null
      throw error
    }
  }

  return {
    preparePut: async ({ key, contentType, contentLength, expiresInSeconds }) => {
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket,
          Key: key,
          ContentType: contentType,
          ContentLength: contentLength,
          // The bucket refuses a second write to the key, so a replayed URL cannot swap finalized bytes.
          IfNoneMatch: "*",
        }),
        {
          expiresIn: expiresInSeconds,
          signableHeaders: new Set(["content-type", "content-length", "if-none-match"]),
        }
      )
      return {
        url,
        headers: { "content-type": contentType, "if-none-match": "*" },
        expiresAt: addSeconds(parseUtc(now()), expiresInSeconds),
      }
    },

    head: async (key) => {
      try {
        const output = await client.send(new HeadObjectCommand({ Bucket, Key: key }))
        return { sizeBytes: output.ContentLength ?? 0, ...servingMetaOf(output) }
      } catch (error) {
        if (isMissingObject(error)) return null
        throw error
      }
    },

    readRange: async (key, start, end) => {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
        throw new BadRequestError("Invalid byte range")
      }
      const output = await getObject(key, `bytes=${start}-${end}`)
      if (!output?.Body) return null
      return readCapped(output.Body.transformToWebStream(), end - start + 1, "truncate")
    },

    getStream: async (key, range?: ByteRange): Promise<BlobStream | null> => {
      if (range !== undefined && !isValidByteRange(range)) {
        throw new BadRequestError("Invalid byte range")
      }
      const output = await getObject(
        key,
        range === undefined ? undefined : `bytes=${range.start}-${range.end}`
      )
      if (!output?.Body) return null
      return {
        body: output.Body.transformToWebStream(),
        sizeBytes: output.ContentLength ?? 0,
        ...servingMetaOf(output),
      }
    },

    getBytes: async (key, { maxBytes }) => {
      const output = await getObject(key)
      if (!output?.Body) return null
      const body = output.Body.transformToWebStream()
      if ((output.ContentLength ?? 0) > maxBytes) {
        await body.cancel().catch(() => undefined)
        throw new BlobTooLargeError(maxBytes)
      }
      return readCapped(body, maxBytes, "throw")
    },

    finalize: async (key, meta) => {
      try {
        await client.send(new CopyObjectCommand(finalizeCommandInput(Bucket, key, meta)))
      } catch (error) {
        if (isMissingObject(error)) throw new BlobNotFoundError()
        throw error
      }
    },

    delete: async (key) => {
      try {
        await client.send(new DeleteObjectCommand({ Bucket, Key: key }))
      } catch (error) {
        if (isMissingObject(error)) return
        throw error
      }
    },
  }
}
