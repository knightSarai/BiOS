import { expect, test, type Page } from "@playwright/test"
import {
  capture,
  enterWorkspace,
  idFromUrl,
  makeRunKey,
  queryData,
  signIn,
  workspace,
} from "./support"

const runKey = makeRunKey()

type StoredDocument = { title: string; excerpt: string } | null
type StoredActivity = { id: string; parentId: string | null } | null

const storedDocument = (page: Page, id: string) =>
  queryData<StoredDocument>(page, "documents.byId", { workspace, id })

const storedActivity = (page: Page, id: string) =>
  queryData<StoredActivity>(page, "activities.byId", { workspace, id })

// The editor batches typing for 250 ms, so a quiet second means every edit went out.
const trackContentAppends = (page: Page) => {
  let inFlight = 0
  let lastActivity = performance.now()
  const isAppend = (url: string) => url.includes("content.append")
  page.on("request", (request) => {
    if (!isAppend(request.url())) return
    inFlight += 1
    lastActivity = performance.now()
  })
  const finish = (url: string) => {
    if (!isAppend(url)) return
    inFlight -= 1
    lastActivity = performance.now()
  }
  page.on("requestfinished", (request) => finish(request.url()))
  page.on("requestfailed", (request) => finish(request.url()))
  return () =>
    expect
      .poll(() => inFlight === 0 && performance.now() - lastActivity > 1000, {
        timeout: 15_000,
      })
      .toBe(true)
}

test("server-backed web app: data persists, deletes undo, offline typing resends", async ({
  page,
  context,
}, testInfo) => {
  const areaName = `Practice ${runKey}`
  const parentKey = `${runKey}-1`
  const childKey = `${runKey}-2`
  const parentTitle = "Piano block"
  const childTitle = "Warm-up scales"
  const documentTitle = `Practice log ${runKey}`
  const bodyText = "Body line one."
  const offlineText = " Typed while offline."
  const appendsSettled = trackContentAppends(page)
  const mainNav = page.getByRole("navigation", { name: "Main" })
  const editor = page.getByRole("textbox", { name: "Document" })
  const subActivities = page.getByRole("region", { name: "Sub-activities" })
  const parentActions = page.getByRole("button", {
    name: `Actions for ${runKey}-1`,
  })

  let parentId = ""
  let childId = ""
  let documentId = ""

  await test.step("sign in and enter the workspace", async () => {
    await signIn(page)
    await enterWorkspace(page)
  })

  await test.step("create an area, an activity and a sub-activity", async () => {
    await mainNav.getByRole("button", { name: "New area" }).click()
    const dialog = page.getByRole("dialog", { name: "New area" })
    await dialog.getByRole("textbox", { name: "Name" }).fill(areaName)
    await dialog.getByRole("textbox", { name: "Key" }).fill(runKey)
    await dialog.getByRole("button", { name: "Create area" }).click()
    await expect(dialog).toBeHidden()

    await mainNav.getByRole("link", { name: areaName }).click()
    await expect(
      page.getByRole("button", { name: `Rename ${areaName}` })
    ).toBeVisible()
    await page
      .getByRole("main")
      .getByRole("button", { name: "New activity" })
      .first()
      .click()
    await page.getByPlaceholder("Activity title").fill(parentTitle)
    await page.getByRole("button", { name: /Create activity/ }).click()

    await page
      .getByRole("link", { name: new RegExp(`${parentKey} ${parentTitle}`) })
      .click()
    await expect(parentActions).toBeVisible()
    parentId = idFromUrl(page, "activities")

    await subActivities
      .getByRole("button", { name: "Add sub-activities" })
      .click()
    await subActivities.getByPlaceholder("Sub-activity title").fill(childTitle)
    await subActivities
      .getByRole("button", { name: "Create", exact: true })
      .click()
    const childLink = subActivities.getByRole("link", {
      name: `${childKey} ${childTitle}`,
    })
    await expect(childLink).toBeVisible()
    childId = decodeURIComponent(
      ((await childLink.getAttribute("href")) ?? "").split("/").pop() ?? ""
    )
    expect(childId).not.toBe("")
  })

  await test.step("write a document with text and a drawing", async () => {
    await mainNav.getByRole("button", { name: "New in notebook" }).click()
    await page.getByRole("menuitem", { name: "New document" }).click()
    await page.waitForURL("**/documents/**")
    documentId = idFromUrl(page, "documents")

    // The activity's editor shares the "Document" label and lingers during the route change.
    await expect(
      page.getByRole("button", { name: "Document actions" })
    ).toBeVisible()
    await expect(editor).toHaveCount(1)
    await editor.getByRole("heading", { level: 1, name: "Untitled" }).click()
    await page.keyboard.type(documentTitle)
    await page.keyboard.press("Enter")
    await page.keyboard.type(bodyText)
    await page.keyboard.press("Enter")
    await page.keyboard.type("/drawing")
    await expect(page.getByRole("option", { name: "Drawing" })).toBeVisible()
    await page.keyboard.press("Enter")

    const drawing = page.getByRole("dialog", { name: "Drawing" })
    await drawing.getByRole("button", { name: "Rectangle (R)" }).click()
    const canvas = await drawing.getByRole("application").boundingBox()
    if (!canvas) throw new Error("The drawing canvas has no size.")
    await page.mouse.move(canvas.x + 200, canvas.y + 200)
    await page.mouse.down()
    await page.mouse.move(canvas.x + 320, canvas.y + 270, { steps: 5 })
    await page.mouse.move(canvas.x + 420, canvas.y + 320, { steps: 5 })
    await page.mouse.up()
    await expect(
      drawing.getByRole("complementary", { name: "Shape style" })
    ).toBeVisible()
    await drawing.getByRole("button", { name: "Done" }).click()
    await expect(drawing).toBeHidden()
    await expect(
      editor.getByRole("button", { name: /^Drawing\. Press Enter/ })
    ).toBeVisible()

    await appendsSettled()
    await expect
      .poll(() => storedDocument(page, documentId))
      .toMatchObject({ title: documentTitle, excerpt: bodyText })
  })

  await test.step("reload: document, drawing, activity and sub-activity persist", async () => {
    await page.reload()
    await expect(
      editor.getByRole("heading", { level: 1, name: documentTitle })
    ).toBeVisible()
    await expect(editor.getByText(bodyText)).toBeVisible()
    await expect(
      editor.getByRole("button", { name: /^Drawing\. Press Enter/ })
    ).toBeVisible()
    await capture(page, testInfo, "step8c-online-document.png")

    await page.goto(`/${workspace}/activities/${parentId}`)
    await expect(parentActions).toBeVisible()
    await expect(
      subActivities.getByRole("link", { name: `${childKey} ${childTitle}` })
    ).toBeVisible()
  })

  await test.step("DL1: deleting the parent takes its sub-activity, restoring brings both back", async () => {
    await parentActions.click()
    await page.getByRole("menuitem", { name: "Delete" }).click()
    const confirm = page.getByRole("dialog", { name: `Delete ${parentKey}?` })
    await confirm.getByRole("button", { name: "Delete" }).click()
    await expect(page.getByText(`Deleted ${parentKey}`)).toBeVisible()
    await expect(page.getByRole("link", { name: parentKey })).toHaveCount(0)
    await expect.poll(() => storedActivity(page, parentId)).toBeNull()
    await expect.poll(() => storedActivity(page, childId)).toBeNull()

    await page.getByRole("button", { name: "Undo" }).click()
    await expect.poll(() => storedActivity(page, parentId)).not.toBeNull()

    await page.reload()
    await expect(
      page.getByRole("link", {
        name: new RegExp(`${parentKey} ${parentTitle}`),
      })
    ).toBeVisible()
    await page.goto(`/${workspace}/activities/${parentId}`)
    await expect(parentActions).toBeVisible()
    await expect(
      subActivities.getByRole("link", { name: `${childKey} ${childTitle}` })
    ).toBeVisible()
    await expect
      .poll(() => storedActivity(page, childId))
      .toMatchObject({ id: childId, parentId })
  })

  await test.step("O1: offline shows the word, disables changes, and resends typing on reconnect", async () => {
    const activityPage = await context.newPage()
    await activityPage.goto(`/${workspace}/activities/${parentId}`)
    const newDocument = activityPage
      .getByRole("region", { name: "Documents" })
      .getByRole("button", { name: "New document" })
    await expect(newDocument).toBeEnabled()

    await page.bringToFront()
    await page.goto(`/${workspace}/documents/${documentId}`)
    const body = editor.getByRole("paragraph").filter({ hasText: bodyText })
    await expect(body).toBeVisible()

    await context.setOffline(true)
    await expect(page.getByRole("status").getByText("Offline")).toBeVisible()
    await expect(
      activityPage.getByRole("status").getByText("Offline")
    ).toBeVisible()
    const attachDocument = activityPage
      .getByRole("region", { name: "Documents" })
      .getByRole("button", { name: "Attach a document" })
    await expect(newDocument).toBeDisabled()
    await expect(newDocument).toHaveAttribute("title", "Needs a connection")
    await expect(attachDocument).toBeDisabled()
    await expect(attachDocument).toHaveAttribute("title", "Needs a connection")
    await capture(activityPage, testInfo, "step8c-offline-state.png")

    await mainNav.getByRole("button", { name: "New in notebook" }).click()
    await expect(
      page.getByRole("menuitem", { name: "New document" })
    ).toBeDisabled()
    await page.keyboard.press("Escape")

    await body.click()
    await page.keyboard.press("End")
    await page.keyboard.type(offlineText)
    await expect(body).toHaveText(`${bodyText}${offlineText}`)

    await context.setOffline(false)
    await expect(page.getByRole("status").getByText("Offline")).toHaveCount(0)
    await expect
      .poll(() => storedDocument(page, documentId), { timeout: 20_000 })
      .toMatchObject({ excerpt: `${bodyText}${offlineText}` })

    await page.reload()
    await expect(
      editor
        .getByRole("paragraph")
        .filter({ hasText: `${bodyText}${offlineText}` })
    ).toBeVisible()
    await activityPage.close()
  })
})
