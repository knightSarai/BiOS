import { deflateSync } from "node:zlib"
import { expect, test, type Locator, type Page } from "@playwright/test"
import { baseURL, filesBaseURL } from "./e2e-env"
import {
  enterWorkspace,
  idFromUrl,
  makeRunKey,
  signIn,
  workspace,
} from "./support"

const runKey = makeRunKey()

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

const crc32 = (bytes: Buffer) => {
  let c = 0xffffffff
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const pngChunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

const solidPng = (
  width: number,
  height: number,
  rgb: [number, number, number]
) => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array(width).fill(rgb).flat()),
  ])
  const pixels = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"
)
const HTML = Buffer.from("<html><script>alert(document.cookie)</script></html>")

const png = (name: string, rgb: [number, number, number] = [40, 120, 200]) => ({
  name,
  mimeType: "image/png",
  buffer: solidPng(48, 32, rgb),
})
const pdf = (name: string) => ({
  name,
  mimeType: "application/pdf",
  buffer: PDF,
})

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

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const filesUrlPattern = (suffix: string) =>
  new RegExp(`^${escapeRegExp(filesBaseURL)}/f/[^/]+/[^/]+/${suffix}`)

const hrefOf = async (link: Locator) => {
  const href = await link.getAttribute("href")
  if (!href) throw new Error("The link has no href.")
  return href
}

const trayNames = (tray: Locator) =>
  tray
    .getByRole("list", { name: "Attached files" })
    .getByRole("listitem")
    .evaluateAll((items) =>
      items.map((item) => item.getAttribute("aria-label"))
    )

const attachToTray = async (
  tray: Locator,
  files: Parameters<Locator["setInputFiles"]>[0]
) => {
  await expect(tray.getByRole("button", { name: "Attach file" })).toBeEnabled()
  await tray.locator('input[type="file"]').setInputFiles(files)
}

const newDocument = async (page: Page) => {
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("button", { name: "New in notebook" })
    .click()
  await page.getByRole("menuitem", { name: "New document" }).click()
  await page.waitForURL("**/documents/**")
  await expect(
    page.getByRole("button", { name: "Document actions" })
  ).toBeVisible()
  return idFromUrl(page, "documents")
}

test.beforeEach(async ({ page }) => {
  await signIn(page)
  await enterWorkspace(page)
})

test("editor: inline image and file upload, caption persists, download and inline PDF headers", async ({
  page,
}) => {
  const appendsSettled = trackContentAppends(page)
  const editor = page.getByRole("textbox", { name: "Document" })
  const imageName = `inline-${runKey}.png`
  const pdfName = `inline-${runKey}.pdf`
  const caption = `Practice chart ${runKey}`

  await test.step("insert an image with /image and a PDF with /file", async () => {
    await newDocument(page)
    await expect(editor).toHaveCount(1)
    await editor.getByRole("heading", { level: 1, name: "Untitled" }).click()
    await page.keyboard.type(`Uploads ${runKey}`)
    await page.keyboard.press("Enter")

    await page.keyboard.type("/image")
    await expect(page.getByRole("option", { name: "Image" })).toBeVisible()
    const imageChooser = page.waitForEvent("filechooser")
    await page.keyboard.press("Enter")
    await (await imageChooser).setFiles(png(imageName))

    const image = editor.getByRole("img", { name: imageName })
    await expect(image).toBeVisible()
    // The block keeps showing the local copy; the download link appears once the server has the file.
    await expect(
      editor.getByRole("link", { name: "Download" }).first()
    ).toHaveAttribute("href", filesUrlPattern("[^/?]+\\?download=1$"))

    await editor.getByRole("textbox", { name: "Caption" }).first().fill(caption)
    await editor
      .getByRole("textbox", { name: "Caption" })
      .first()
      .press("Enter")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("End")
    await page.keyboard.press("Enter")

    await page.keyboard.type("/file")
    await expect(
      page.getByRole("option", { name: "File", exact: true })
    ).toBeVisible()
    const fileChooser = page.waitForEvent("filechooser")
    await page.keyboard.press("Enter")
    await (await fileChooser).setFiles(pdf(pdfName))
    await expect(editor.getByText(pdfName)).toBeVisible()
    await expect(editor.getByText(/application\/pdf/)).toBeVisible()
    await appendsSettled()
  })

  await test.step("reload: the image renders and the caption persists", async () => {
    await page.reload()
    const image = editor.getByRole("img", { name: caption })
    await expect(image).toBeVisible()
    await expect
      .poll(() =>
        image.evaluate((element: HTMLImageElement) => element.naturalWidth)
      )
      .toBeGreaterThan(0)
    await expect(
      editor.getByRole("textbox", { name: "Caption" }).first()
    ).toHaveValue(caption)
    await expect(editor.getByText(pdfName)).toBeVisible()
  })

  await test.step("download and inline links send the right headers", async () => {
    const imageDownload = editor.getByRole("link", { name: "Download" }).first()
    const imageResponse = await page.request.get(await hrefOf(imageDownload))
    expect(imageResponse.status()).toBe(200)
    expect(imageResponse.headers()["content-disposition"]).toMatch(
      /^attachment;/
    )

    // The innermost box holding both the name and its links is the file card.
    const pdfCard = editor
      .locator("div")
      .filter({ has: page.getByText(pdfName, { exact: true }) })
      .filter({ has: page.getByRole("link", { name: "Open in new tab" }) })
      .last()
    const pdfOpen = pdfCard.getByRole("link", { name: "Open in new tab" })
    const pdfOpenHref = await hrefOf(pdfOpen)
    expect(pdfOpenHref).toMatch(filesUrlPattern(`${escapeRegExp(pdfName)}$`))
    const pdfResponse = await page.request.get(pdfOpenHref)
    expect(pdfResponse.status()).toBe(200)
    expect(pdfResponse.headers()["content-type"]).toBe("application/pdf")
    expect(pdfResponse.headers()["content-disposition"]).toMatch(/^inline/)
    expect(pdfResponse.headers()["content-security-policy"]).toBe(
      "default-src 'none'; object-src 'self'"
    )

    const pdfDownload = pdfCard.getByRole("link", { name: "Download" })
    expect(await hrefOf(pdfDownload)).toContain("?download=1")
    const downloadResponse = await page.request.get(await hrefOf(pdfDownload))
    expect(downloadResponse.headers()["content-disposition"]).toMatch(
      /^attachment;/
    )
  })
})

test("two origins: the app never serves file bytes and the files host serves nothing else", async ({
  page,
}) => {
  const pdfName = `isolation-${runKey}.pdf`
  const tray = page
    .getByRole("complementary", { name: "Document details" })
    .getByRole("region", { name: "Files" })

  await newDocument(page)
  await attachToTray(tray, [pdf(pdfName)])
  await expect.poll(() => trayNames(tray)).toEqual([pdfName])
  const openHref = await hrefOf(tray.getByRole("link", { name: `Open ${pdfName}` }))
  const filePath = new URL(openHref).pathname
  expect(new URL(openHref).origin).toBe(filesBaseURL)
  const [, , workspaceId, fileId] = filePath.split("/")

  await test.step("the media cookie, not the app session, unlocks the file", async () => {
    const cookies = await page.context().cookies(filesBaseURL)
    expect(cookies.map((cookie) => cookie.name)).toEqual(["bios_media"])
    const [media] = cookies
    expect(media?.domain).toBe("uploads.bios.localhost")
    expect(media?.httpOnly).toBe(true)
    expect(media?.sameSite).toBe("Lax")

    const appCookies = await page.context().cookies(baseURL)
    expect(appCookies.some((cookie) => cookie.name === "bios_media")).toBe(false)

    const response = await page.request.get(openHref)
    expect(response.status()).toBe(200)
    expect(response.headers()["content-type"]).toBe("application/pdf")
    expect(response.headers()["content-disposition"]).toMatch(/^inline/)
    expect(response.headers()["content-security-policy"]).toBe(
      "default-src 'none'; object-src 'self'"
    )
  })

  await test.step("the app origin has no file routes", async () => {
    for (const path of [
      `/f/${workspaceId}/${fileId}`,
      `/f/${workspaceId}/${fileId}/${pdfName}`,
      `/api/files/${workspaceId}/${fileId}`,
      `/api/files/${workspaceId}/${fileId}/${pdfName}`,
    ]) {
      const response = await page.request.get(`${baseURL}${path}`, {
        maxRedirects: 0,
      })
      expect(response.status(), path).not.toBe(200)
      expect(response.status(), path).toBeLessThan(500)
      const type = response.headers()["content-type"] ?? ""
      expect(type, path).not.toContain("application/pdf")
      expect(type, path).not.toContain("application/octet-stream")
    }
  })

  await test.step("the files host has no app routes", async () => {
    for (const path of ["/", "/sign-in", "/api/trpc", "/api/auth/get-session"]) {
      const response = await page.request.get(`${filesBaseURL}${path}`)
      expect(response.status(), path).toBe(404)
    }
  })
})

test("attachment trays: activity and area trays upload, persist, reorder, detach and delete with Undo", async ({
  page,
}) => {
  const mainNav = page.getByRole("navigation", { name: "Main" })
  const areaName = `Files ${runKey}`
  const areaKey = `F${runKey.slice(0, 3)}`
  const activityTitle = "Recital prep"
  const imageName = `tray-${runKey}.png`
  const pdfName = `tray-${runKey}.pdf`
  const spoofName = `spoof-${runKey}.png`
  const tray = page
    .getByRole("complementary", { name: "Activity properties" })
    .getByRole("region", { name: "Files" })

  await test.step("create an area and an activity", async () => {
    await mainNav.getByRole("button", { name: "New area" }).click()
    const dialog = page.getByRole("dialog", { name: "New area" })
    await dialog.getByRole("textbox", { name: "Name" }).fill(areaName)
    await dialog.getByRole("textbox", { name: "Key" }).fill(areaKey)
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
    await page.getByPlaceholder("Activity title").fill(activityTitle)
    await page.getByRole("button", { name: /Create activity/ }).click()
    await page
      .getByRole("link", { name: new RegExp(`${areaKey}-1 ${activityTitle}`) })
      .click()
    await page.waitForURL("**/activities/**")
  })

  await test.step("attach a PNG and a PDF to the activity tray", async () => {
    await expect(tray.getByText("No files yet.")).toBeVisible()
    await attachToTray(tray, [png(imageName), pdf(pdfName)])
    await expect.poll(() => trayNames(tray)).toEqual([imageName, pdfName])
    const thumbnail = tray.getByRole("img", { name: imageName })
    await expect
      .poll(() =>
        thumbnail.evaluate((element: HTMLImageElement) => element.naturalWidth)
      )
      .toBeGreaterThan(0)
  })

  await test.step("reload: both files persist; reorder them", async () => {
    await page.reload()
    await expect.poll(() => trayNames(tray)).toEqual([imageName, pdfName])
    await tray.getByRole("button", { name: `Move ${pdfName} up` }).click()
    await expect.poll(() => trayNames(tray)).toEqual([pdfName, imageName])
    await page.reload()
    await expect.poll(() => trayNames(tray)).toEqual([pdfName, imageName])
  })

  await test.step("detach the image, then Undo puts it back in place", async () => {
    await tray.getByRole("button", { name: `Detach ${imageName}` }).click()
    await expect.poll(() => trayNames(tray)).toEqual([pdfName])
    await page.getByRole("button", { name: "Undo" }).click()
    await expect.poll(() => trayNames(tray)).toEqual([pdfName, imageName])
    await page.reload()
    await expect.poll(() => trayNames(tray)).toEqual([pdfName, imageName])
  })

  await test.step("delete the PDF, then Undo restores it", async () => {
    await tray.getByRole("button", { name: `Delete ${pdfName}` }).click()
    await expect.poll(() => trayNames(tray)).toEqual([imageName])
    await page.getByRole("button", { name: "Undo" }).click()
    await expect.poll(() => trayNames(tray)).toEqual([pdfName, imageName])
    await page.reload()
    await expect.poll(() => trayNames(tray)).toEqual([pdfName, imageName])
  })

  await test.step("tray links: inline PDF and forced download", async () => {
    const open = tray.getByRole("link", { name: `Open ${pdfName}` })
    const inline = await page.request.get(await hrefOf(open))
    expect(inline.status()).toBe(200)
    expect(inline.headers()["content-type"]).toBe("application/pdf")
    expect(inline.headers()["content-disposition"]).toMatch(/^inline/)
    expect(inline.headers()["content-security-policy"]).toBe(
      "default-src 'none'; object-src 'self'"
    )

    const download = tray.getByRole("link", { name: `Download ${imageName}` })
    const forced = await page.request.get(await hrefOf(download))
    expect(forced.status()).toBe(200)
    expect(forced.headers()["content-disposition"]).toMatch(/^attachment;/)
  })

  await test.step("an HTML file posing as a PNG is served as a sandboxed download", async () => {
    await attachToTray(tray, [
      { name: spoofName, mimeType: "image/png", buffer: HTML },
    ])
    await expect.poll(() => trayNames(tray)).toContain(spoofName)
    const response = await page.request.get(
      await hrefOf(tray.getByRole("link", { name: `Open ${spoofName}` }))
    )
    expect(response.status()).toBe(200)
    expect(response.headers()["content-type"]).not.toBe("image/png")
    expect(response.headers()["content-disposition"]).toMatch(/^attachment/)
    expect(response.headers()["content-security-policy"]).toContain("sandbox")
    expect(response.headers()["x-content-type-options"]).toBe("nosniff")
  })

  await test.step("area Files tab: attach a file and see the count", async () => {
    await mainNav.getByRole("link", { name: areaName }).click()
    const filesTab = page.getByRole("tab", { name: /^Files/ })
    await expect(filesTab).toHaveText("Files 0")
    await filesTab.click()
    await expect(page).toHaveURL(/tab=files/)
    const areaTray = page
      .getByRole("tabpanel")
      .getByRole("region", { name: "Files" })
    await attachToTray(areaTray, [pdf(`area-${runKey}.pdf`)])
    await expect.poll(() => trayNames(areaTray)).toEqual([`area-${runKey}.pdf`])
    await expect(filesTab).toHaveText("Files 1")
    await page.reload()
    await expect.poll(() => trayNames(areaTray)).toEqual([`area-${runKey}.pdf`])
  })
})

test("document tray: a document's side panel holds its own files", async ({
  page,
}) => {
  const name = `doc-tray-${runKey}.pdf`
  const tray = page
    .getByRole("complementary", { name: "Document details" })
    .getByRole("region", { name: "Files" })

  await newDocument(page)
  await attachToTray(tray, [pdf(name)])
  await expect.poll(() => trayNames(tray)).toEqual([name])
  await page.reload()
  await expect.poll(() => trayNames(tray)).toEqual([name])
  expect(
    await page.request
      .get(await hrefOf(tray.getByRole("link", { name: `Download ${name}` })))
      .then((response) => response.headers()["content-disposition"])
  ).toMatch(/^attachment;/)
  expect(page.url()).toContain(`/${workspace}/documents/`)
})

// Playwright can't write files to the system clipboard, so the paste carries them the way a
// browser hands a copied screenshot or file to the page.
const pasteFiles = (
  target: Locator,
  files: Array<{ name: string; mimeType: string; buffer: Buffer }>,
  text = ""
) =>
  target.evaluate(
    (element, { files: payload, text: plain }) => {
      const data = new DataTransfer()
      for (const file of payload) {
        const bytes = Uint8Array.from(atob(file.base64), (char) =>
          char.charCodeAt(0)
        )
        data.items.add(new File([bytes], file.name, { type: file.mimeType }))
      }
      if (plain) data.setData("text/plain", plain)
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        })
      )
    },
    {
      files: files.map((file) => ({
        name: file.name,
        mimeType: file.mimeType,
        base64: file.buffer.toString("base64"),
      })),
      text,
    }
  )

test("new activity: pasted images in the notes are saved with the activity", async ({
  page,
}) => {
  const mainNav = page.getByRole("navigation", { name: "Main" })
  const areaName = `Draft ${runKey}`
  const areaKey = `D${runKey.slice(0, 3)}`
  const activityTitle = `Scales ${runKey}`
  const fromTitle = `title-paste-${runKey}.png`
  const fromNotes = `notes-paste-${runKey}.png`
  const dialog = page.getByRole("dialog", { name: "New activity" })
  const notes = dialog.getByRole("textbox", { name: "Notes" })
  const body = page.getByRole("textbox", { name: "Document" })

  await test.step("open the New activity dialog in a new area", async () => {
    await mainNav.getByRole("button", { name: "New area" }).click()
    const areaDialog = page.getByRole("dialog", { name: "New area" })
    await areaDialog.getByRole("textbox", { name: "Name" }).fill(areaName)
    await areaDialog.getByRole("textbox", { name: "Key" }).fill(areaKey)
    await areaDialog.getByRole("button", { name: "Create area" }).click()
    await expect(areaDialog).toBeHidden()
    await mainNav.getByRole("link", { name: areaName }).click()
    await expect(
      page.getByRole("button", { name: `Rename ${areaName}` })
    ).toBeVisible()
    await page.keyboard.press("c")
    await expect(dialog).toBeVisible()
    await expect(notes.locator("p").first()).toHaveAttribute(
      "data-placeholder",
      "Add notes or a plan."
    )
  })

  await test.step("paste one image into the title and one into the notes", async () => {
    const titleInput = dialog.getByPlaceholder("Activity title")
    await titleInput.fill(activityTitle)
    await pasteFiles(titleInput, [png(fromTitle, [200, 60, 40])])
    await expect(titleInput).toHaveValue(activityTitle)
    await expect(notes.getByRole("img", { name: fromTitle })).toBeVisible()

    await notes.locator("p").last().click()
    await page.keyboard.type("Warm up slowly")
    // A file manager copies the file's name as text alongside the file.
    await pasteFiles(notes, [png(fromNotes)], fromNotes)
    await expect(notes.getByRole("img", { name: fromNotes })).toBeVisible()
    await expect(notes.getByText("Warm up slowly")).toBeVisible()
    await expect(notes.getByRole("link", { name: "Download" })).toHaveCount(2)
  })

  await test.step("Ctrl+Enter in the notes creates the activity", async () => {
    await notes.press("Control+Enter")
    await expect(dialog).toBeHidden()
    await page
      .getByRole("link", { name: new RegExp(`${areaKey}-1 ${activityTitle}`) })
      .click()
    await page.waitForURL("**/activities/**")
  })

  await test.step("the activity's body holds both images, and they render after reload", async () => {
    await expect(body.getByText("Warm up slowly")).toBeVisible()
    await page.reload()
    for (const name of [fromTitle, fromNotes]) {
      const image = body.getByRole("img", { name })
      await expect(image).toBeVisible()
      await expect
        .poll(() =>
          image.evaluate((element: HTMLImageElement) => element.naturalWidth)
        )
        .toBeGreaterThan(0)
    }
    await expect(
      body.getByRole("heading", { level: 1, name: activityTitle })
    ).toBeVisible()
  })
})
