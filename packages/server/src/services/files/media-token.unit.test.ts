import { afterEach, describe, expect, it, vi } from "vitest"
import { parseUtc } from "@knight-os/core/datetime"
import {
  canAccessFile,
  FilesSigningSecretMissingError,
  resolveFilesSigningSecret,
  signMediaToken,
  verifyMediaToken,
} from "./media-token"
import { signCompactToken } from "./signed-token"

const SECRET = "media-token-test-secret"
const START = parseUtc("2026-12-06T10:00:00.000Z")

afterEach(() => {
  vi.useRealTimers()
})

const freezeAt = (instant: string) => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(instant)
}

describe("media tokens", () => {
  it("round-trips a workspace token with a 30-minute default lifetime", () => {
    freezeAt(START)
    const { token, expiresAt } = signMediaToken({ sub: "user-1", ws: ["ws-a", "ws-b"] }, SECRET)

    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(expiresAt).toBe("2026-12-06T10:30:00.000Z")
    expect(verifyMediaToken(token, SECRET)).toEqual({
      sub: "user-1",
      ws: ["ws-a", "ws-b"],
      iat: 1796551200,
      exp: 1796553000,
    })
  })

  it("rejects an expired token", () => {
    freezeAt(START)
    const { token } = signMediaToken({ sub: "user-1", ws: ["ws-a"], ttlSeconds: 60 }, SECRET)

    vi.setSystemTime("2026-12-06T10:00:59.000Z")
    expect(verifyMediaToken(token, SECRET)).not.toBeNull()
    vi.setSystemTime("2026-12-06T10:01:00.000Z")
    expect(verifyMediaToken(token, SECRET)).toBeNull()
  })

  it("rejects a tampered payload or signature", () => {
    const { token } = signMediaToken({ sub: "user-1", ws: ["ws-a"] }, SECRET)
    const [payload, signature] = token.split(".") as [string, string]
    const widened = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), ws: ["ws-a", "ws-z"] })
    ).toString("base64url")

    expect(verifyMediaToken(`${widened}.${signature}`, SECRET)).toBeNull()
    const flipped = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`
    expect(verifyMediaToken(`${payload}.${flipped}`, SECRET)).toBeNull()
    expect(verifyMediaToken(`${payload}`, SECRET)).toBeNull()
    expect(verifyMediaToken("", SECRET)).toBeNull()
  })

  it("accepts only the exact signature text, not other spellings of the same bytes", () => {
    const { token } = signMediaToken({ sub: "user-1", ws: ["ws-a"] }, SECRET)
    const [payload, signature] = token.split(".") as [string, string]
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    // A 32-byte HMAC leaves two unused low bits in the last base64url character.
    const flippedUnusedBit = alphabet[alphabet.indexOf(signature.at(-1)!) ^ 1]!
    const sameBytes = `${signature.slice(0, -1)}${flippedUnusedBit}`

    expect(Buffer.from(sameBytes, "base64url")).toEqual(Buffer.from(signature, "base64url"))
    expect(verifyMediaToken(`${payload}.${sameBytes}`, SECRET)).toBeNull()
    expect(verifyMediaToken(`${token}=`, SECRET)).toBeNull()
    expect(verifyMediaToken(`${token}=; Max-Age=99999999; SameSite=None`, SECRET)).toBeNull()
    expect(verifyMediaToken(`${token}!`, SECRET)).toBeNull()
  })

  it("rejects a token signed with another secret", () => {
    const { token } = signMediaToken({ sub: "user-1", ws: ["ws-a"] }, SECRET)
    expect(verifyMediaToken(token, "another-secret")).toBeNull()
  })

  it("scopes a workspace token to its workspaces", () => {
    const { token } = signMediaToken({ sub: "user-1", ws: ["ws-a"] }, SECRET)
    const payload = verifyMediaToken(token, SECRET)!

    expect(canAccessFile(payload, "ws-a", "file-1")).toBe(true)
    expect(canAccessFile(payload, "ws-a", "file-2")).toBe(true)
    expect(canAccessFile(payload, "ws-b", "file-1")).toBe(false)
  })

  it("scopes a single-file token to one file", () => {
    const { token } = signMediaToken({ sub: "user-1", ws: ["ws-a"], fileId: "file-1" }, SECRET)
    const payload = verifyMediaToken(token, SECRET)!

    expect(payload.fileId).toBe("file-1")
    expect(canAccessFile(payload, "ws-a", "file-1")).toBe(true)
    expect(canAccessFile(payload, "ws-a", "file-2")).toBe(false)
    expect(canAccessFile(payload, "ws-b", "file-1")).toBe(false)
  })

  it("refuses a token that names no workspaces", () => {
    const iat = 1796551200
    freezeAt(START)
    expect(
      verifyMediaToken(
        signCompactToken("media", { sub: "user-1", iat, exp: iat + 60 }, SECRET),
        SECRET
      )
    ).toBeNull()
  })
})

describe("resolveFilesSigningSecret", () => {
  it("prefers FILES_SIGNING_SECRET", () => {
    expect(
      resolveFilesSigningSecret({ FILES_SIGNING_SECRET: "explicit", BETTER_AUTH_SECRET: "auth" })
    ).toBe("explicit")
  })

  it("derives a distinct key from BETTER_AUTH_SECRET", () => {
    const derived = resolveFilesSigningSecret({ BETTER_AUTH_SECRET: "auth" })
    expect(derived).toMatch(/^[0-9a-f]{64}$/)
    expect(derived).not.toBe("auth")
    expect(resolveFilesSigningSecret({ BETTER_AUTH_SECRET: "auth" })).toBe(derived)
  })

  it("fails closed without a secret outside test runs", () => {
    for (const env of [{ NODE_ENV: "production" }, { NODE_ENV: "development" }, {}]) {
      expect(() => resolveFilesSigningSecret(env)).toThrow(FilesSigningSecretMissingError)
    }
    expect(resolveFilesSigningSecret({ NODE_ENV: "test" })).toEqual(expect.any(String))
    expect(resolveFilesSigningSecret({ VITEST: "true" })).toEqual(expect.any(String))
  })

  it("rejects any token spelling other than the one it signed", () => {
    const { token } = signMediaToken({ sub: "user-1", ws: ["ws-1"] }, SECRET)
    const [payload, signature] = token.split(".") as [string, string]
    expect(verifyMediaToken(token, SECRET)).not.toBeNull()
    for (const forged of [
      `${token}; Domain=.example.com`,
      `${token}=`,
      ` ${token}`,
      `${payload}.${signature}==`,
      `${payload}+.${signature}`,
      `${token}.extra`,
      "a".repeat(4097),
    ]) {
      expect(verifyMediaToken(forged, SECRET)).toBeNull()
    }
    const last = signature.at(-1)!
    const sibling = String.fromCharCode(last.charCodeAt(0) ^ 1)
    if (/[A-Za-z0-9_-]/.test(sibling)) {
      expect(verifyMediaToken(`${payload}.${signature.slice(0, -1)}${sibling}`, SECRET)).toBeNull()
    }
  })
})
