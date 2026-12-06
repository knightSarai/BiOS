import tseslint from "typescript-eslint"
import { defineConfig } from "eslint/config"

const runtimeMessage =
  "@knight-os/editor-core runs on server, desktop and mobile. Keep the DOM, React, prosemirror-view, drivers and Node-only modules out of it."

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
      "no-restricted-globals": ["error", { name: "Buffer", message: runtimeMessage }],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["node:*"], message: runtimeMessage },
            { group: ["react", "react-dom", "react/*"], message: runtimeMessage },
            { group: ["prosemirror-view", "prosemirror-view/*"], message: runtimeMessage },
            { group: ["@tursodatabase/*"], message: runtimeMessage },
            { group: ["better-auth", "better-auth/*"], message: runtimeMessage },
          ],
        },
      ],
    },
  },
  {
    files: ["src/**/*.test.ts"],
    rules: { "no-restricted-imports": "off", "no-restricted-globals": "off" },
  }
)
