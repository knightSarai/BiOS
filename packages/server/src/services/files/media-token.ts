import { createHmac } from "node:crypto"
import { z } from "zod"
import { fromUnixSeconds, type UtcDatetime } from "@knight-os/core/datetime"
import { nowUnixSeconds, signCompactToken, verifyCompactToken } from "./signed-token"

export const DEFAULT_MEDIA_TOKEN_TTL_SECONDS = 30 * 60

// Test runs only: dev and production read a real secret from .env or fail.
const TEST_FALLBACK_SECRET = "knight-os-test-files-signing-secret"

// The files server opens no database, so a token carries every workspace it may read.
const mediaTokenPayloadSchema = z.object({
  sub: z.string().min(1),
  ws: z.array(z.string().min(1)),
  fileId: z.string().min(1).optional(),
  iat: z.number().int(),
  exp: z.number().int(),
})

export type MediaTokenPayload = z.infer<typeof mediaTokenPayloadSchema>

export class FilesSigningSecretMissingError extends Error {
  constructor() {
    super("FILES_SIGNING_SECRET (or BETTER_AUTH_SECRET) must be set to sign file URLs")
    this.name = "FilesSigningSecretMissingError"
  }
}

// Derived rather than reused, so a leaked file token key never signs Better Auth sessions.
export const resolveFilesSigningSecret = (
  env: Partial<
    Record<"FILES_SIGNING_SECRET" | "BETTER_AUTH_SECRET" | "NODE_ENV" | "VITEST", string>
  > = process.env
) => {
  const explicit = env.FILES_SIGNING_SECRET?.trim()
  if (explicit) return explicit
  const authSecret = env.BETTER_AUTH_SECRET?.trim()
  if (authSecret) {
    return createHmac("sha256", authSecret).update("knight-os/files-signing").digest("hex")
  }
  if (env.NODE_ENV === "test" || Boolean(env.VITEST)) return TEST_FALLBACK_SECRET
  throw new FilesSigningSecretMissingError()
}

export const signMediaToken = (
  input: { sub: string; ws: string[]; fileId?: string; ttlSeconds?: number },
  secret: string = resolveFilesSigningSecret()
): { token: string; expiresAt: UtcDatetime } => {
  const iat = nowUnixSeconds()
  const exp = iat + (input.ttlSeconds ?? DEFAULT_MEDIA_TOKEN_TTL_SECONDS)
  const payload: MediaTokenPayload = {
    sub: input.sub,
    ws: input.ws,
    ...(input.fileId !== undefined && { fileId: input.fileId }),
    iat,
    exp,
  }
  return {
    token: signCompactToken("media", payload, secret),
    expiresAt: fromUnixSeconds(exp),
  }
}

export const verifyMediaToken = (
  token: string,
  secret: string = resolveFilesSigningSecret()
): MediaTokenPayload | null => {
  const parsed = mediaTokenPayloadSchema.safeParse(verifyCompactToken("media", token, secret))
  if (!parsed.success) return null
  if (parsed.data.exp <= nowUnixSeconds()) return null
  return parsed.data
}

export const canAccessFile = (
  payload: MediaTokenPayload,
  workspaceId: string,
  fileId: string
) =>
  payload.ws.includes(workspaceId) &&
  (payload.fileId === undefined || payload.fileId === fileId)
