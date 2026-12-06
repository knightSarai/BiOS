import { eq } from "drizzle-orm"
import {
  createClient,
  type InArgs,
  type InStatement,
} from "@tursodatabase/serverless/compat"
import type { UtcDatetime } from "@knight-os/core/datetime"
import {
  acquireLocalLibsqlClient,
  assertNotInLocalTransaction,
  resolveAppDatabasePath,
  type LibsqlClient,
} from "../sqlite"
import { enforceForeignKeys, type CloudLibsqlClient } from "./cloud-client"
import { constructAuthDb, migrateAuthClient } from "./libsql"
import { createManagedHandle } from "./managed-handle"
import {
  defaultTursoAppDb,
  resetDefaultTursoAppDb,
  type TursoAppDbCoordinator,
} from "./turso-app-db"

import * as schema from "./schema"
export * from "./schema"
export { AUTH_MIGRATIONS_TABLE } from "./libsql"

export type CloudClientFactory = (target: {
  url: string
  authToken: string
}) => CloudLibsqlClient

export type AuthDbOptions = {
  localPath?: string
  turso?: TursoAppDbCoordinator
  createCloudClient?: CloudClientFactory
  refreshBackoffSeconds?: number
  onRefreshError?: (error: unknown) => void
}

type OpenedClient = {
  client: LibsqlClient
  close: () => Promise<void>
  expiresAt: UtcDatetime | null
}

type Source =
  | { mode: "local"; path: string }
  | { mode: "turso"; coordinator: TursoAppDbCoordinator }

const resolveSource = (options: AuthDbOptions): Source => {
  if (options.turso) return { mode: "turso", coordinator: options.turso }
  if (options.localPath !== undefined) {
    return { mode: "local", path: options.localPath }
  }
  const coordinator = defaultTursoAppDb()
  return coordinator
    ? { mode: "turso", coordinator }
    : { mode: "local", path: resolveAppDatabasePath() }
}

const createLazyAuthClient = (
  options: AuthDbOptions
): LibsqlClient & { closeAndWait: () => Promise<void> } => {
  const createCloudClient = options.createCloudClient ?? createClient

  const openClient = async (from: Source): Promise<OpenedClient> => {
    if (from.mode === "local") {
      const client = acquireLocalLibsqlClient(from.path)
      return {
        client,
        close: async () => {
          client.close()
        },
        expiresAt: null,
      }
    }
    const target = await from.coordinator.target()
    const raw = createCloudClient({ url: target.url, authToken: target.authToken })
    try {
      const client = await enforceForeignKeys(raw)
      return { client, close: client.closeAsync, expiresAt: target.expiresAt }
    } catch (error) {
      raw.close()
      throw error
    }
  }

  const handle = createManagedHandle<Source, OpenedClient>({
    resolveSource: () => resolveSource(options),
    beforeGet: (source) => {
      const resolved = source ?? resolveSource(options)
      if (resolved.mode === "local") assertNotInLocalTransaction(resolved.path)
    },
    open: async (from, { runMigrations }) => {
      const opened = await openClient(from)
      if (!runMigrations) return opened
      try {
        await migrateAuthClient(opened.client)
      } catch (error) {
        await opened.close()
        throw error
      }
      return opened
    },
    close: (opened) => opened.close(),
    refreshBackoffSeconds: options.refreshBackoffSeconds,
    onRefreshError: options.onRefreshError,
    shouldBackoff: (source) => source?.mode === "turso",
  })

  const ensure = async () => (await handle.get()).client

  return {
    execute: async (statement: InStatement, args?: InArgs) => {
      const client = await ensure()
      return typeof statement === "string"
        ? client.execute(statement, args)
        : client.execute(statement)
    },
    batch: async (statements, mode) => (await ensure()).batch(statements, mode),
    migrate: async (statements) => (await ensure()).migrate(statements),
    transaction: async (mode) => (await ensure()).transaction(mode),
    close: () => {
      void handle.close()
    },
    closeAndWait: handle.close,
  }
}

export const createAuthDb = (options: AuthDbOptions = {}) =>
  constructAuthDb(createLazyAuthClient(options))

const defaultAuthClient = createLazyAuthClient({
  onRefreshError: (error) => {
    console.warn("[auth] Background auth database token refresh failed", error)
  },
})

export const db = constructAuthDb(defaultAuthClient)

export type DB = typeof db

// The next query reopens the database, reading APP_DATABASE_PATH and TURSO_* again.
export const resetAuthDb = () => {
  db.$client.close()
  resetDefaultTursoAppDb()
}

export const closeAuthDb = async () => {
  await defaultAuthClient.closeAndWait()
  resetDefaultTursoAppDb()
}

export const promoteToAdmin = async (userId: string) =>
  db
    .update(schema.users)
    .set({ role: "admin" })
    .where(eq(schema.users.id, userId))
