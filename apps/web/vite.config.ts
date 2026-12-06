import { cpSync, existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import { devtools } from "@tanstack/devtools-vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact, { reactCompilerPreset } from "@vitejs/plugin-react"
import babel from "@rolldown/plugin-babel"
import tailwindcss from "@tailwindcss/vite"
import { nitro } from "nitro/vite"
import { reactCompilerLogger } from "./react-compiler-logger.ts"

if (existsSync("../../.env")) process.loadEnvFile("../../.env")

const MIGRATION_BUNDLES = {
  auth: "../../packages/auth/src/db/migrations",
  app: "../../packages/server/src/db/migrations",
  data: "../../packages/data/src/migrations",
} as const

// The server bundle resolves `migrations/<name>` above its chunks, since bundling drops the
// folders that sit next to each package's source.
const copyMigrations = (serverDir: string) => {
  for (const [name, source] of Object.entries(MIGRATION_BUNDLES)) {
    const target = join(serverDir, "migrations", name)
    rmSync(target, { recursive: true, force: true })
    cpSync(fileURLToPath(new URL(source, import.meta.url)), target, {
      recursive: true,
    })
  }
}

const config = defineConfig(({ mode }) => ({
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    devtools(),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
    babel({
      presets: [
        reactCompilerPreset({ target: "19", logger: reactCompilerLogger }),
      ],
    }),
    mode === "production"
      ? nitro({
          hooks: {
            compiled: (instance) => {
              copyMigrations(instance.options.output.serverDir)
            },
          },
        })
      : null,
  ].filter(Boolean),
}))

export default config
