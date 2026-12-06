import { auth } from "@knight-os/auth"
import { findUserByEmail } from "@knight-os/auth/data-access"
import { E2E_ADMIN } from "./e2e-env"

// No headers means better-auth trusts the call as server-side and skips the admin session check.
if (!(await findUserByEmail(E2E_ADMIN.email))) {
  await auth.api.createUser({ body: { ...E2E_ADMIN, role: "admin" } })
}
