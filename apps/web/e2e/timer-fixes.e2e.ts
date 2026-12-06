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

type StoredTimer = { timer: { mode: "up" | "down" } | null } | null
type StoredEntry = { source: string; recording: string | null }

const storedActivity = (page: Page, id: string) =>
  queryData<StoredTimer>(page, "activities.byId", { workspace, id })

const storedRecordings = async (page: Page, activityId: string) =>
  (
    await queryData<StoredEntry[]>(page, "timeEntries.list", {
      workspace,
      activityId,
    })
  ).map((entry) => entry.recording)

// A clock that has run for at least a second, as the timer and its rows read it.
const ranAClock = /0?0:(0[1-9]|[1-5]\d)/
const took = new RegExp(`Took\\s*(${ranAClock.source})`)

test("timer: repeats count down each, Done stops the timer, laps keep their own time", async ({
  page,
}, testInfo) => {
  const areaName = `Timers ${runKey}`
  const mainNav = page.getByRole("navigation", { name: "Main" })
  const subActivities = page.getByRole("region", { name: "Sub-activities" })
  const properties = page.getByRole("complementary", {
    name: "Activity properties",
  })

  const newActivity = async (title: string) => {
    await mainNav.getByRole("link", { name: areaName }).click()
    await expect(
      page.getByRole("button", { name: `Rename ${areaName}` })
    ).toBeVisible()
    await page
      .getByRole("main")
      .getByRole("button", { name: "New activity" })
      .first()
      .click()
    const dialog = page.getByRole("dialog", { name: "New activity" })
    await dialog.getByPlaceholder("Activity title").fill(title)
    return dialog
  }

  const openActivity = async (title: string) => {
    await page
      .getByRole("link", { name: new RegExp(`^${runKey}-\\d+ ${title}( |$)`) })
      .click()
    await expect(page.getByRole("button", { name: /^Status: / })).toBeVisible()
    return idFromUrl(page, "activities")
  }

  await test.step("sign in and make an area", async () => {
    await signIn(page)
    await enterWorkspace(page)
    await mainNav.getByRole("button", { name: "New area" }).click()
    const dialog = page.getByRole("dialog", { name: "New area" })
    await dialog.getByRole("textbox", { name: "Name" }).fill(areaName)
    await dialog.getByRole("textbox", { name: "Key" }).fill(runKey)
    await dialog.getByRole("button", { name: "Create area" }).click()
    await expect(dialog).toBeHidden()
  })

  await test.step("repeats: the countdown is each repeat's, never the parent's", async () => {
    const dialog = await newActivity("Scales")
    await dialog.getByRole("button", { name: "Repeat" }).click()
    await page.getByRole("textbox", { name: "Times" }).fill("2")
    await dialog.getByPlaceholder("Activity title").click()

    const duration = dialog.getByRole("textbox", {
      name: "Duration per repeat",
    })
    await duration.click()
    await page.keyboard.press("ControlOrMeta+a")
    await page.keyboard.type("0100")
    await expect(duration).toHaveValue("01:00")
    await expect(dialog.getByText("each", { exact: true })).toBeVisible()
    await dialog.getByRole("button", { name: /Create activity/ }).click()
    await expect(dialog).toBeHidden()

    const parentId = await openActivity("Scales")
    await expect(page.getByRole("button", { name: /^Edit timer/ })).toHaveCount(
      0
    )
    for (const repeat of ["Scales 1", "Scales 2"]) {
      await expect(
        subActivities.getByRole("textbox", { name: `${repeat} timer` })
      ).toHaveValue("01:00")
    }
    await expect
      .poll(async () => (await storedActivity(page, parentId))?.timer?.mode)
      .toBe("up")
  })

  await test.step("the floating dock marks a running stopwatch done", async () => {
    const dialog = await newActivity("Read")
    await dialog.getByRole("button", { name: /Create activity/ }).click()
    await expect(dialog).toBeHidden()
    const readId = await openActivity("Read")
    await page.getByRole("button", { name: "Start", exact: true }).click()
    await expect(page.getByRole("button", { name: "Pause" })).toBeVisible()
    await page.waitForTimeout(2000)

    await mainNav.getByRole("link", { name: areaName }).click()
    await expect(
      page.getByRole("button", { name: `Rename ${areaName}` })
    ).toBeVisible()
    const pause = page.getByRole("button", { name: "Pause", exact: true })
    const markDone = page.getByRole("button", { name: "Mark done" })
    await expect(pause).toBeVisible()
    await expect(markDone).toBeVisible()
    await capture(page, testInfo, "step8e-floating-dock-done.png")

    await markDone.click()
    await expect(page.getByText("Marked Read done")).toBeVisible()
    await expect(pause).toHaveCount(0)
    await expect
      .poll(() => storedRecordings(page, readId))
      .toEqual(["recorded"])

    await page.goto(`/${workspace}/activities/${readId}`)
    await expect(
      page.getByRole("button", { name: "Status: Done" })
    ).toBeVisible()
    await expect(properties).toContainText(took)
  })

  await test.step("full screen laps, then Done stops it and every lap keeps its time", async () => {
    const dialog = await newActivity("Run")
    await dialog.getByRole("button", { name: /Create activity/ }).click()
    await expect(dialog).toBeHidden()
    await openActivity("Run")
    await page.getByRole("button", { name: "Start", exact: true }).click()
    await page.waitForTimeout(2000)
    await page.getByRole("button", { name: "Full screen" }).click()

    const full = page.getByRole("dialog", { name: "Full screen timer" })
    await expect(full.getByRole("button", { name: "Pause" })).toBeVisible()
    await expect(full.getByRole("button", { name: "Lap" })).toBeVisible()
    await expect(full.getByRole("button", { name: "Done" })).toBeVisible()
    await full.getByRole("button", { name: "Lap" }).click()
    await expect(full.getByText("Lap 2")).toBeVisible()
    await page.waitForTimeout(2000)
    await full.getByRole("button", { name: "Done" }).click()

    await expect(
      full.getByRole("button", { name: "Back to the activity" })
    ).toBeVisible()
    await expect(full.getByRole("button", { name: "Pause" })).toHaveCount(0)
    await full.getByRole("button", { name: "Close full screen" }).click()
    await expect(full).toBeHidden()

    await expect(
      page.getByRole("button", { name: "Status: Done" })
    ).toBeVisible()
    const lapRow = (title: string) =>
      subActivities.getByRole("listitem").filter({
        has: page.getByRole("link", {
          name: new RegExp(`^${runKey}-\\d+ ${title}( |$)`),
        }),
      })
    await expect(lapRow("Lap 1")).toContainText(ranAClock)
    await expect(lapRow("Lap 2")).toContainText(ranAClock)
    await capture(page, testInfo, "step8e-laps-and-done.png")

    await subActivities
      .getByRole("link", { name: new RegExp(`^${runKey}-\\d+ Lap 1( |$)`) })
      .click()
    await expect(
      page.getByRole("button", { name: "Status: Done" })
    ).toBeVisible()
    await expect(properties).toContainText(took)
    await expect(properties).not.toContainText("No time")
  })
})
