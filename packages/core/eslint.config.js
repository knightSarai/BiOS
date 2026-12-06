import tseslint from "typescript-eslint"
import { defineConfig } from "eslint/config"

const dayjsTzMessage =
  "On a .tz() value, dayjs startOf/endOf and unit comparisons take the offset from the host timezone and are wrong on daylight saving days. Use startOfDayUtc, endOfDayUtc or toLocalDate from @knight-os/core/datetime."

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
      "no-restricted-syntax": [
        "error",
        {
          selector:
            'CallExpression[callee.property.name=/^(startOf|endOf)$/]:has(CallExpression[callee.property.name="tz"])',
          message: dayjsTzMessage,
        },
        {
          selector:
            'CallExpression[callee.property.name=/^(isSame|isBefore|isAfter|isSameOrBefore|isSameOrAfter)$/][arguments.length=2]:has(CallExpression[callee.property.name="tz"])',
          message: dayjsTzMessage,
        },
      ],
    },
  }
)
