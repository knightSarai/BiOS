import tseslint from "typescript-eslint"
import { defineConfig } from "eslint/config"

const runtimeMessage =
  "@knight-os/mcp is transport-free and runs wherever the web server does. Keep drivers and Node-only modules out of it; the caller passes them in through the context."

export default defineConfig(
  { ignores: ["**/dist/**", "**/coverage/**"] },
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "no-restricted-globals": ["error", { name: "Buffer", message: runtimeMessage }],
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["node:*"], message: runtimeMessage },
            { group: ["@tursodatabase/*"], message: runtimeMessage },
            { group: ["better-auth", "better-auth/*"], message: runtimeMessage },
            {
              group: ["@knight-os/auth", "@knight-os/auth/*"],
              message: "Only import types from @knight-os/auth; the route resolves the key.",
              allowTypeImports: true,
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/**/*.test.ts"],
    rules: { "@typescript-eslint/no-restricted-imports": "off", "no-restricted-globals": "off" },
  }
)
