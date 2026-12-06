import { describe, expect, it } from "vitest"
import { ssrCallOrigin } from "./ssr-origin"

const configured = "http://localhost:3000"

describe("ssrCallOrigin", () => {
  it("calls a dev server back on the loopback port it was reached on", () => {
    for (const reached of ["http://localhost:3005/a", "http://127.0.0.1:4100/", "http://[::1]:5173/x"]) {
      const requestUrl = new URL(reached)
      expect(ssrCallOrigin({ isDev: true, requestUrl, configured })).toBe(requestUrl.origin)
    }
  })

  it("keeps the configured origin for a public Host in dev", () => {
    const requestUrl = new URL("https://bios.example.com/")
    expect(ssrCallOrigin({ isDev: true, requestUrl, configured })).toBe(configured)
  })

  it("ignores the request's Host in production, loopback or not", () => {
    for (const reached of ["http://localhost:6379/", "http://127.0.0.1:22/", "http://[::1]:8080/", "https://bios.example.com/"]) {
      expect(ssrCallOrigin({ isDev: false, requestUrl: new URL(reached), configured })).toBe(configured)
    }
  })

  it("falls back to the configured origin when the request URL can't be read", () => {
    expect(ssrCallOrigin({ isDev: true, requestUrl: null, configured })).toBe(configured)
  })
})
