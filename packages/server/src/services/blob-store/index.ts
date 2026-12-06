import { createLocalBlobStore, resolveBlobsDir } from "./local-blob-store"
import { createS3BlobStore } from "./s3-blob-store"
import type { BlobStore } from "./types"

type BlobStoreEnv = Partial<
  Record<
    | "BLOBS_DIR"
    | "S3_ENDPOINT"
    | "S3_BUCKET"
    | "S3_REGION"
    | "S3_ACCESS_KEY_ID"
    | "S3_SECRET_ACCESS_KEY",
    string
  >
>

export class IncompleteS3ConfigError extends Error {
  constructor(missing: readonly string[]) {
    super(`Incomplete S3 configuration: S3_BUCKET is set but ${missing.join(", ")} missing`)
    this.name = "IncompleteS3ConfigError"
  }
}

const value = (raw: string | undefined) => raw?.trim() || undefined

export const createBlobStoreFromEnv = (env: BlobStoreEnv = process.env): BlobStore => {
  const bucket = value(env.S3_BUCKET)
  if (!bucket) return createLocalBlobStore({ dir: resolveBlobsDir(env) })

  const region = value(env.S3_REGION)
  const accessKeyId = value(env.S3_ACCESS_KEY_ID)
  const secretAccessKey = value(env.S3_SECRET_ACCESS_KEY)
  const endpoint = value(env.S3_ENDPOINT)
  const missing = [
    !region && "S3_REGION",
    !accessKeyId && "S3_ACCESS_KEY_ID",
    !secretAccessKey && "S3_SECRET_ACCESS_KEY",
  ].filter((name): name is string => typeof name === "string")
  if (!region || !accessKeyId || !secretAccessKey) throw new IncompleteS3ConfigError(missing)

  return createS3BlobStore({
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    ...(endpoint !== undefined && { endpoint }),
  })
}

export const blobStore: BlobStore = createBlobStoreFromEnv()

export {
  createLocalBlobStore,
  LOCAL_UPLOAD_PATH,
  receiveLocalUpload,
  resolveBlobPath,
  resolveBlobsDir,
  UploadInProgressError,
  UploadSizeMismatchError,
  verifyLocalUploadToken,
  type LocalBlobStoreOptions,
  type LocalUploadPayload,
} from "./local-blob-store"
export { createS3BlobStore, createS3Client, type S3BlobStoreOptions } from "./s3-blob-store"
export {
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
  type PreparedPut,
  type PreparePutInput,
} from "./types"
