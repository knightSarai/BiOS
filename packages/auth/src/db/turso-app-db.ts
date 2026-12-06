import {
  now,
  parseUtc,
  secondsBetween,
  type UtcDatetime,
} from "@knight-os/core/datetime"
import {
  createTursoPlatformClient,
  normalizeTursoDbPrefix,
  resolveTursoEnvConfig,
  tursoAppDbNameFor,
  type TursoPlatformClient,
  type TursoToken,
} from "./turso-platform"

export const TOKEN_REFRESH_MARGIN_SECONDS = 3600

export type AppDbPlatform = Pick<
  TursoPlatformClient,
  "ensureDatabase" | "createGroupToken"
>

export type TursoAppDbOptions = {
  group?: string
  useTursoDb?: boolean
  dbPrefix?: string
} & ({ organization: string; apiToken: string } | { platform: AppDbPlatform })

export type TursoAppDbTarget = {
  url: string
  authToken: string
  expiresAt: UtcDatetime
  dbName: string
}

export type TursoAppDbCoordinator = {
  dbName: string
  target: () => Promise<TursoAppDbTarget>
}

export const tokenExpiresSoon = (expiresAt: UtcDatetime) =>
  secondsBetween(parseUtc(now()), expiresAt) <= TOKEN_REFRESH_MARGIN_SECONDS

export const tokenStillValid = (expiresAt: UtcDatetime) =>
  secondsBetween(parseUtc(now()), expiresAt) > 0

export const createTursoAppDbCoordinator = (
  options: TursoAppDbOptions
): TursoAppDbCoordinator => {
  const group = options.group ?? "default"
  const useTursoDb = options.useTursoDb ?? false
  const dbName = tursoAppDbNameFor(normalizeTursoDbPrefix(options.dbPrefix))
  const platform: AppDbPlatform =
    "platform" in options
      ? options.platform
      : createTursoPlatformClient({
          organization: options.organization,
          apiToken: options.apiToken,
        })

  let hostname: Promise<string> | null = null
  let groupToken: TursoToken | null = null
  let refreshingGroupToken: Promise<TursoToken> | null = null

  const ensureHostname = () => {
    hostname ??= platform
      .ensureDatabase(dbName, { group, useTursoDb })
      .then((database) => database.hostname)
      .catch((error: unknown) => {
        hostname = null
        throw error
      })
    return hostname
  }

  const currentGroupToken = () => {
    if (groupToken && !tokenExpiresSoon(groupToken.expiresAt)) {
      return Promise.resolve(groupToken)
    }
    refreshingGroupToken ??= platform
      .createGroupToken(group, { expiration: "7d", authorization: "full-access" })
      .then((token) => {
        groupToken = token
        return token
      })
      .finally(() => {
        refreshingGroupToken = null
      })
    return refreshingGroupToken
  }

  const target = async (): Promise<TursoAppDbTarget> => {
    const [host, token] = await Promise.all([
      ensureHostname(),
      currentGroupToken(),
    ])
    return {
      url: `https://${host}`,
      authToken: token.jwt,
      expiresAt: token.expiresAt,
      dbName,
    }
  }

  return { dbName, target }
}

let defaultCoordinator: TursoAppDbCoordinator | null | undefined

// Auth and app handles both resolve through this one instance, so they share a group token.
export const defaultTursoAppDb = (): TursoAppDbCoordinator | null => {
  if (defaultCoordinator === undefined) {
    const config = resolveTursoEnvConfig()
    defaultCoordinator = config ? createTursoAppDbCoordinator(config) : null
  }
  return defaultCoordinator
}

export const resetDefaultTursoAppDb = () => {
  defaultCoordinator = undefined
}
