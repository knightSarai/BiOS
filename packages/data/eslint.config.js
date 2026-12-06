import tseslint from "typescript-eslint"
import { defineConfig } from "eslint/config"

const runtimeMessage =
  "@knight-os/data runs on server, desktop and mobile. Keep drivers, auth and Node-only modules out of shared runtime code; pass them in through the context."

export default defineConfig(
  { ignores: ["**/dist/**", "**/coverage/**", "src/migrations/**"] },
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      "no-restricted-globals": ["error", { name: "Buffer", message: runtimeMessage }],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["node:*"], message: runtimeMessage },
            { group: ["@tursodatabase/*"], message: runtimeMessage },
            { group: ["better-auth", "better-auth/*"], message: runtimeMessage },
            { group: ["@knight-os/auth", "@knight-os/auth/*"], message: runtimeMessage },
            { group: ["@knight-os/server", "@knight-os/server/*"], message: runtimeMessage },
            {
              group: [
                "drizzle-orm/tursodatabase/*",
                "drizzle-orm/better-sqlite3",
                "drizzle-orm/better-sqlite3/*",
                "drizzle-orm/*/migrator",
              ],
              message: runtimeMessage,
            },
            { group: ["react", "react-dom", "react/*"], message: runtimeMessage },
          ],
        },
      ],
    },
  },
  {
    files: [
      "src/**/*.test.ts",
      "src/**/*.test-d.ts",
      "src/test/**/*.ts",
      "src/migrations-folder.ts",
    ],
    rules: { "no-restricted-imports": "off", "no-restricted-globals": "off" },
  },
)
