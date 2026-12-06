import tseslint from "typescript-eslint"
import { defineConfig } from "eslint/config"

export default defineConfig({
  files: ["*.ts"],
  languageOptions: {
    parser: tseslint.parser,
    ecmaVersion: "latest",
    sourceType: "module",
  },
})
