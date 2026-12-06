import { createHmac, timingSafeEqual } from "node:crypto"
import { now } from "@knight-os/core/datetime"

export type TokenPurpose = "media" | "local-upload"

export const nowUnixSeconds = () => Math.floor(now().getTime() / 1000)

const signature = (purpose: TokenPurpose, encodedPayload: string, secret: string) =>
  createHmac("sha256", secret).update(`${purpose}.${encodedPayload}`).digest()

// The purpose is part of the signed input, so an upload token never verifies as a media token.
export const signCompactToken = (
  purpose: TokenPurpose,
  payload: Record<string, unknown>,
  secret: string
) => {
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url")
  const encodedSignature = signature(purpose, encodedPayload, secret).toString("base64url")
  return `${encodedPayload}.${encodedSignature}`
}

export const verifyCompactToken = (
  purpose: TokenPurpose,
  token: string,
  secret: string
): unknown => {
  const parts = token.split(".")
  if (parts.length !== 2) return null
  const [encodedPayload, encodedSignature] = parts as [string, string]
  if (!encodedPayload || !encodedSignature) return null

  const expected = signature(purpose, encodedPayload, secret)
  const actual = Buffer.from(encodedSignature, "base64url")
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null

  try {
    return JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"))
  } catch {
    return null
  }
}
