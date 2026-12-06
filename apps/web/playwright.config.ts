import { defineConfig, devices } from "@playwright/test"
import { baseURL, dataDir, filesBaseURL, filesPort, port, serverEnv } from "./e2e/e2e-env"

const node24 = 'PATH="/usr/local/bin:$PATH"'

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? "list" : [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: [
    {
      // A fresh database each start: migrate, add the admin, then serve.
      command: [
        `rm -rf "${dataDir}"`,
        `mkdir -p "${dataDir}"`,
        `${node24} pnpm --dir ../.. db:migrate`,
        `${node24} pnpm --filter @knight-os/auth exec tsx ../../apps/web/e2e/create-admin.ts`,
        `${node24} pnpm exec vite dev --port ${port} --strictPort`,
      ].join(" && "),
      cwd: import.meta.dirname,
      url: `${baseURL}/api/health`,
      env: serverEnv,
      // A dev server already on the port may be wired to real Turso, so E2E always starts its own.
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      // Shares the app server's env, so both use the same temp blob folder and signing secret.
      command: `${node24} pnpm --filter @knight-os/files exec tsx src/main.ts`,
      cwd: import.meta.dirname,
      url: `${filesBaseURL}/health`,
      env: { ...serverEnv, FILES_PORT: String(filesPort) },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
})
