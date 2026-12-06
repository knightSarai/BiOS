import { describe, expect, it } from "vitest"
import { utcPlusSeconds } from "@knight-os/core/datetime"
import {
  createTursoAppDbCoordinator,
  type AppDbPlatform,
} from "./turso-app-db"
import type { DatabaseOptions } from "./turso-platform"

const SEVEN_DAYS_SECONDS = 7 * 86_400

const createFakePlatform = () => {
  const calls = {
    ensureDatabase: [] as Array<{ name: string } & DatabaseOptions>,
    groupTokens: [] as Array<{ group: string; expiration: string; authorization: string }>,
  }
  const settings = { tokenTtlSeconds: SEVEN_DAYS_SECONDS, failEnsure: false }
  let issued = 0

  const platform: AppDbPlatform = {
    ensureDatabase: async (name, options) => {
      calls.ensureDatabase.push({ name, ...options })
      if (settings.failEnsure) throw new Error("Turso Platform API is unavailable")
      return { id: `id-${name}`, name, hostname: `${name}-acme.turso.io`, group: options.group }
    },
    createGroupToken: async (group, { expiration, authorization }) => {
      calls.groupTokens.push({ group, expiration, authorization })
      issued += 1
      return { jwt: `group-token-${issued}`, expiresAt: utcPlusSeconds(settings.tokenTtlSeconds) }
    },
  }
  return { platform, calls, settings }
}

describe("createTursoAppDbCoordinator", () => {
  it("targets the <prefix>app database with a 7-day full-access group token", async () => {
    const { platform, calls } = createFakePlatform()
    const coordinator = createTursoAppDbCoordinator({
      platform,
      group: "eu",
      useTursoDb: true,
      dbPrefix: "dev",
    })

    const target = await coordinator.target()

    expect(coordinator.dbName).toBe("dev-app")
    expect(target).toEqual({
      url: "https://dev-app-acme.turso.io",
      authToken: "group-token-1",
      expiresAt: expect.any(String),
      dbName: "dev-app",
    })
    expect(calls.ensureDatabase).toEqual([
      { name: "dev-app", group: "eu", useTursoDb: true },
    ])
    expect(calls.groupTokens).toEqual([
      { group: "eu", expiration: "7d", authorization: "full-access" },
    ])
  })

  it("defaults to the unprefixed app database in the default group", async () => {
    const { platform, calls } = createFakePlatform()

    await createTursoAppDbCoordinator({ platform }).target()

    expect(calls.ensureDatabase).toEqual([
      { name: "app", group: "default", useTursoDb: false },
    ])
  })

  it("ensures the database and mints the token once for concurrent callers", async () => {
    const { platform, calls } = createFakePlatform()
    const coordinator = createTursoAppDbCoordinator({ platform })

    const targets = await Promise.all([
      coordinator.target(),
      coordinator.target(),
      coordinator.target(),
    ])
    await coordinator.target()

    expect(new Set(targets.map((target) => target.authToken))).toEqual(
      new Set(["group-token-1"])
    )
    expect(calls.ensureDatabase).toHaveLength(1)
    expect(calls.groupTokens).toHaveLength(1)
  })

  it("refreshes the group token once it is within an hour of expiry", async () => {
    const { platform, calls, settings } = createFakePlatform()
    settings.tokenTtlSeconds = 1800
    const coordinator = createTursoAppDbCoordinator({ platform })

    const first = await coordinator.target()
    settings.tokenTtlSeconds = SEVEN_DAYS_SECONDS
    const [second, third] = await Promise.all([
      coordinator.target(),
      coordinator.target(),
    ])
    const fourth = await coordinator.target()

    expect(first.authToken).toBe("group-token-1")
    expect(second.authToken).toBe("group-token-2")
    expect(third.authToken).toBe("group-token-2")
    expect(fourth.authToken).toBe("group-token-2")
    expect(calls.groupTokens).toHaveLength(2)
    expect(calls.ensureDatabase).toHaveLength(1)
  })

  it("retries the database lookup after a failure", async () => {
    const { platform, calls, settings } = createFakePlatform()
    settings.failEnsure = true
    const coordinator = createTursoAppDbCoordinator({ platform })

    await expect(coordinator.target()).rejects.toThrow("unavailable")
    settings.failEnsure = false
    const target = await coordinator.target()

    expect(target.url).toBe("https://app-acme.turso.io")
    expect(calls.ensureDatabase).toHaveLength(2)
  })
})
