import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { utcPlusSeconds } from "@knight-os/core/datetime"
import {
  expirationSeconds,
  type DatabaseOptions,
  type TursoDatabase,
} from "./turso-platform"
import {
  connectLocalWorkspace,
  type CloudConnector,
  type WorkspacePlatform,
} from "./workspace-registry"

const SEVEN_DAYS_SECONDS = 7 * 86_400

// A stand-in Turso Cloud: the platform API is in memory and every "remote" database is a
// local file keyed by hostname, so Cloud-mode registry logic runs without the network.
export const createFakeTursoCloud = () => {
  const dir = mkdtempSync(join(tmpdir(), "knight-os-fake-turso-"))
  const databases = new Map<string, TursoDatabase>()
  const calls = {
    ensureDatabase: [] as Array<{ name: string } & DatabaseOptions>,
    groupTokens: [] as string[],
    databaseTokens: [] as string[],
    connects: [] as Array<{ url: string; authToken: string }>,
    closes: [] as string[],
  }
  const settings = { groupTokenTtlSeconds: SEVEN_DAYS_SECONDS, unavailable: false }
  let issued = 0

  return {
    calls,
    databases,
    settings,
    platform: {
      ensureDatabase: async (name, options) => {
        calls.ensureDatabase.push({ name, ...options })
        if (settings.unavailable) throw new Error("Turso Platform API is unavailable")
        const existing = databases.get(name)
        if (existing) return existing
        const created = {
          id: `id-${name}`,
          name,
          hostname: `${name}-fake-org.aws-test.turso.io`,
          group: options.group,
        }
        databases.set(name, created)
        return created
      },
      createGroupToken: async (group) => {
        calls.groupTokens.push(group)
        issued += 1
        return {
          jwt: `group-token-${issued}`,
          expiresAt: utcPlusSeconds(settings.groupTokenTtlSeconds),
        }
      },
      createDatabaseToken: async (name, options) => {
        calls.databaseTokens.push(name)
        issued += 1
        return {
          jwt: `database-token-${issued}`,
          expiresAt: utcPlusSeconds(expirationSeconds(options.expiration)),
        }
      },
    } satisfies WorkspacePlatform,
    connect: (async ({ url, authToken, migrationsFolder }) => {
      calls.connects.push({ url, authToken })
      const connection = await connectLocalWorkspace(
        join(dir, `${new URL(url).hostname}.db`),
        migrationsFolder
      )
      return {
        db: connection.db,
        close: async () => {
          calls.closes.push(authToken)
          await connection.close()
        },
      }
    }) satisfies CloudConnector,
  }
}
