import { describe, expect, it } from "vitest"
import { uuidV7 } from "./id"
import {
  fileLinkId,
  fileOwnerKeyOf,
  fileOwnerKeySchema,
  fileRefId,
  fileStorageKey,
  isValidUuid,
  parseFileOwnerKey,
  sanitizeFilename,
} from "./files"

describe("sanitizeFilename", () => {
  it("keeps an ordinary name as it is", () => {
    expect(sanitizeFilename("Sparring notes 2026.pdf")).toBe("Sparring notes 2026.pdf")
  })

  it("strips path separators so a name can never point at a folder", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("etcpasswd")
    expect(sanitizeFilename("C:\\Users\\me\\photo.png")).toBe("C:Usersmephoto.png")
  })

  it("drops NUL and control characters", () => {
    expect(sanitizeFilename("ph\u0000o\u0007to\u007f.png")).toBe("photo.png")
  })

  it("collapses whitespace, including tabs and newlines, and trims it", () => {
    expect(sanitizeFilename("  my \t\n  photo   .png  ")).toBe("my photo .png")
  })

  it("removes leading dots so uploads never become hidden files", () => {
    expect(sanitizeFilename("...env")).toBe("env")
    expect(sanitizeFilename(". .bashrc")).toBe("bashrc")
  })

  it("falls back to a plain name when nothing is left", () => {
    expect(sanitizeFilename("")).toBe("file")
    expect(sanitizeFilename(" ../\\.. ")).toBe("file")
    expect(sanitizeFilename("\u0000\u0001")).toBe("file")
  })

  it("caps a long name at 200 characters and keeps its extension", () => {
    const sanitized = sanitizeFilename(`${"a".repeat(300)}.jpeg`)
    expect(sanitized).toHaveLength(200)
    expect(sanitized.endsWith(".jpeg")).toBe(true)
  })

  it("cuts a long name without a usable extension plainly", () => {
    expect(sanitizeFilename("b".repeat(250))).toBe("b".repeat(200))
    const longExtension = `name.${"x".repeat(240)}`
    expect(sanitizeFilename(longExtension)).toBe(longExtension.slice(0, 200))
  })
})

describe("isValidUuid", () => {
  it("accepts generated UUIDv7 ids and other RFC versions in any case", () => {
    expect(isValidUuid(uuidV7())).toBe(true)
    expect(isValidUuid("123e4567-e89b-42d3-a456-426614174000")).toBe(true)
    expect(isValidUuid("123E4567-E89B-42D3-A456-426614174000")).toBe(true)
  })

  it("rejects anything that is not a strict RFC UUID", () => {
    for (const bad of [
      "",
      "not-a-uuid",
      "123e4567e89b42d3a456426614174000",
      "123e4567-e89b-02d3-a456-426614174000",
      "123e4567-e89b-42d3-c456-426614174000",
      "123e4567-e89b-42d3-a456-42661417400g",
      " 123e4567-e89b-42d3-a456-426614174000",
      "123e4567-e89b-42d3-a456-426614174000/../x",
    ]) {
      expect(isValidUuid(bad)).toBe(false)
    }
  })
})

describe("file keys", () => {
  it("builds the storage key from the workspace and the file", () => {
    expect(fileStorageKey("ws-1", "f-1")).toBe("ws-ws-1/f-1")
  })

  it("builds link and ref ids that converge for the same pair", () => {
    expect(fileLinkId("f-1", "goal:g-1")).toBe("f-1|goal:g-1")
    expect(fileRefId("document:d-1", "f-1")).toBe("document:d-1>f-1")
  })

  it("parses every owner kind and round-trips with fileOwnerKeyOf", () => {
    for (const kind of ["activity", "document", "goal", "area"] as const) {
      const owner = { kind, id: "x:1" }
      expect(parseFileOwnerKey(fileOwnerKeyOf(owner))).toEqual(owner)
    }
  })

  it("rejects unknown kinds, missing ids and missing separators", () => {
    expect(parseFileOwnerKey("folder:1")).toBeNull()
    expect(parseFileOwnerKey("goal:")).toBeNull()
    expect(parseFileOwnerKey("goal")).toBeNull()
    expect(fileOwnerKeySchema.safeParse("area:a-1").success).toBe(true)
    expect(fileOwnerKeySchema.safeParse("routine:r-1").success).toBe(false)
  })
})
