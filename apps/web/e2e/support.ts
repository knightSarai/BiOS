import { join } from "node:path"
import { expect, type Page, type TestInfo } from "@playwright/test"
import { E2E_ADMIN, E2E_WORKSPACE } from "./e2e-env"

const workspace = E2E_WORKSPACE.slug

// A reused server keeps its data, so each run works in an area of its own.
const makeRunKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(5)), (byte) =>
    String.fromCharCode(65 + (byte % 26))
  ).join("")

const shotPath = (testInfo: TestInfo, name: string) => {
  const target = process.env.CAPTURE_SCREENSHOTS
  if (!target) return null
  return target === "1" ? testInfo.outputPath(name) : join(target, name)
}

const capture = async (page: Page, testInfo: TestInfo, name: string) => {
  const path = shotPath(testInfo, name)
  if (!path) return
  // The dev server's devtools launcher would sit over the app in review shots.
  const devtools = page.getByRole("button", { name: "Open TanStack Devtools" })
  if ((await devtools.count()) > 0) {
    await devtools.evaluate((element) => {
      ;(element as HTMLElement).style.visibility = "hidden"
    })
  }
  await page.screenshot({ path })
}

const queryData = async <T>(page: Page, path: string, input: object) => {
  const response = await page.request.get(
    `/api/data/${path}?input=${encodeURIComponent(JSON.stringify(input))}`
  )
  expect(response.ok()).toBe(true)
  return ((await response.json()) as { result: { data: T } }).result.data
}

const idFromUrl = (page: Page, segment: "activities" | "documents") => {
  const match = new RegExp(`/${segment}/([^/?#]+)`).exec(page.url())
  if (!match?.[1]) throw new Error(`No ${segment} id in ${page.url()}`)
  return decodeURIComponent(match[1])
}

const signIn = async (page: Page) => {
  await page.goto("/sign-in")
  // The first cold load can submit the form natively before React hydrates.
  await page.waitForLoadState("networkidle")
  await page.getByRole("textbox", { name: "Email" }).fill(E2E_ADMIN.email)
  await page.getByRole("textbox", { name: "Password" }).fill(E2E_ADMIN.password)
  await page.getByRole("button", { name: "Sign in" }).click()
  await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"))
}

const enterWorkspace = async (page: Page) => {
  await page.goto(`/${workspace}/activities`)
  const notFound = page.getByText("Workspace not found")
  const activities = page.getByRole("heading", { name: "Activities" })
  await expect(notFound.or(activities)).toBeVisible()
  if (await activities.isVisible()) return

  await page.goto("/admin/workspaces/new")
  await page.waitForLoadState("networkidle")
  await page.getByRole("textbox", { name: "Name" }).fill(E2E_WORKSPACE.name)
  await page.getByRole("textbox", { name: "Address" }).fill(workspace)
  await page.getByRole("textbox", { name: "Owner email" }).fill(E2E_ADMIN.email)
  await page.getByRole("button", { name: "Create workspace" }).click()
  await page.waitForURL("**/admin/workspaces")
  await page.goto(`/${workspace}/activities`)
  await expect(activities).toBeVisible()
}

export {
  capture,
  enterWorkspace,
  idFromUrl,
  makeRunKey,
  queryData,
  signIn,
  workspace,
}
