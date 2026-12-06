import { apiKey } from "@better-auth/api-key"
import { betterAuth, type BetterAuthOptions } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError } from "better-auth/api"
import { admin, organization } from "better-auth/plugins"
import { tanstackStartCookies } from "better-auth/tanstack-start"
import { db, type DB } from "./db"
import * as schema from "./db/schema"
import { getAppBaseUrl, isValidWorkspaceSlug } from "./utils"
import { passwordResetEmail, sendEmail } from "./email"
import { ac, roles } from "./permissions"

const assertValidWorkspaceSlug = (slug: string | undefined) => {
  if (slug !== undefined && !isValidWorkspaceSlug(slug)) {
    throw new APIError("BAD_REQUEST", {
      message: `"${slug}" cannot be used as a workspace address`,
    })
  }
}

// MCP keys are minted and revoked server-side only; a session must not mint a bearer key that
// outlives it.
const apiKeyHttpPaths = [
  "/api-key/create",
  "/api-key/update",
  "/api-key/list",
  "/api-key/get",
  "/api-key/delete",
]

export const buildAuthOptions = (database: DB) =>
  ({
    baseURL: getAppBaseUrl(),
    disabledPaths: apiKeyHttpPaths,
    database: drizzleAdapter(database, {
      provider: "sqlite",
      usePlural: true,
      camelCase: false,
      schema,
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      sendResetPassword: async ({ user, url }) => {
        await sendEmail(passwordResetEmail({ to: user.email, url }))
      },
    },
    plugins: [
      admin(),
      apiKey({
        defaultPrefix: "bios_",
        enableMetadata: true,
        rateLimit: { enabled: false },
      }),
      organization({
        ac,
        roles,
        allowUserToCreateOrganization: false,
        organizationHooks: {
          beforeCreateOrganization: async ({ organization }) => {
            assertValidWorkspaceSlug(organization.slug)
          },
          beforeUpdateOrganization: async ({ organization }) => {
            assertValidWorkspaceSlug(organization.slug)
          },
          beforeCreateInvitation: async () => {
            throw new APIError("FORBIDDEN", {
              message: "Invitations are not available",
            })
          },
          beforeDeleteOrganization: async () => {
            throw new APIError("FORBIDDEN", {
              message: "Workspace deletion is not available",
            })
          },
        },
      }),
      tanstackStartCookies(),
    ],
  }) satisfies BetterAuthOptions

export const auth = betterAuth(buildAuthOptions(db))

export type AuthContext = Awaited<ReturnType<typeof auth.api.getSession>>
export type AuthSession = NonNullable<AuthContext>["session"]
export type AuthUser = NonNullable<AuthContext>["user"]
