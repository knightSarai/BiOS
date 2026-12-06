import tseslint from "typescript-eslint"
import { defineConfig } from "eslint/config"

const isolationMessage =
  "The files server never sees app sessions, so it must not import auth, React, TanStack or tRPC."

const statelessMessage =
  "The files server never opens a database: it serves from blob metadata alone. Import from @knight-os/server/files-server."

const isolationPatterns = [
  { group: ["@knight-os/auth", "@knight-os/auth/*"], message: isolationMessage },
  { group: ["@knight-os/server/trpc", "@trpc/*"], message: isolationMessage },
  { group: ["react", "react-dom", "@tanstack/*"], message: isolationMessage },
]

// Tests may seed workspace rows through the app's services; the server itself may not.
const statelessPatterns = [
  {
    group: [
      "@knight-os/data",
      "@knight-os/data/*",
      "@knight-os/server/*",
      "!@knight-os/server/files-server",
      "@tursodatabase/*",
      "better-sqlite3",
      "drizzle-orm",
      "drizzle-orm/*",
    ],
    message: statelessMessage,
  },
]

export default defineConfig(
  { ignores: ["**/dist/**", "**/coverage/**"] },
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      "no-restricted-imports": ["error", { patterns: isolationPatterns }],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/**/*.test.ts", "src/test-setup.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [{ name: "@knight-os/server", message: statelessMessage }],
          patterns: [...isolationPatterns, ...statelessPatterns],
        },
      ],
    },
  },
)
