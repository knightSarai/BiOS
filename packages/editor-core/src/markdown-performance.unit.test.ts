import { describe, expect, it } from "vitest"
import { parseMarkdownToBlocks } from "./markdown"

const repeatTo = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length))

// Each shape took between one and twenty seconds to parse at these sizes when the parser
// rescanned the rest of the line or paragraph per character. Linear parsing takes milliseconds,
// so the budget only has to catch a return to quadratic time on a slow machine.
const BUDGET_MS = 1500

const shapes: Record<string, string> = {
  "soft line breaks": repeatTo("a\n", 160_000),
  "quoted lines": repeatTo("> a\n", 320_000),
  "a heading with a long run of spaces": `# a${" ".repeat(80_000)}b`,
  "a paragraph line with a long run of spaces": `a${" ".repeat(80_000)}b\nc`,
  "a list item with a long run of spaces": `- a${" ".repeat(80_000)}b`,
  "links that never close": repeatTo("[a](", 64_000),
  "angle-bracket links that never close": repeatTo("[a](<b", 120_000),
  "closed links": repeatTo("[a](b) ", 240_000),
  "stray closing brackets": repeatTo("a]", 120_000),
  "emphasis that never closes": repeatTo("*a_ ", 100_000),
  "strikethrough of mismatched lengths": repeatTo("~a ", 100_000) + repeatTo("a~~ ", 100_000),
  "activity tags that never close": repeatTo("<bios-activity id=x>", 400_000),
  "attribute quotes that pair differently per tag": `${repeatTo('<bios-activity a="b c="d e="f ', 120_000)}/>`,
  "code elements that never close": repeatTo("<code>", 240_000),
  "paragraphs inside deeply nested details": `${"<details>\n".repeat(1_000)}${"a\n\n".repeat(30_000)}${"</details>\n".repeat(1_000)}`,
}

// Vitest fails a synchronous test that runs past its timeout once it returns.
describe("markdown parsing time", () => {
  for (const [name, markdown] of Object.entries(shapes)) {
    it(
      `stays linear for ${name}`,
      () => {
        expect(parseMarkdownToBlocks(markdown).length).toBeGreaterThan(0)
      },
      BUDGET_MS
    )
  }
})
