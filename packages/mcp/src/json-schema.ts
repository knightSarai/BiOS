type JsonSchema = { [key: string]: unknown }

const DEFINITION_REF = "#/definitions/"

const isJsonSchema = (value: unknown): value is JsonSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sizeOf = (value: unknown) => JSON.stringify(value).length

const refOf = (id: string) => ({ $ref: `${DEFINITION_REF}${id}` })

const countRefs = (value: unknown, counts: Map<string, number> = new Map()) => {
  if (Array.isArray(value)) {
    for (const each of value) countRefs(each, counts)
  } else if (isJsonSchema(value)) {
    const ref = value.$ref
    if (typeof ref === "string" && ref.startsWith(DEFINITION_REF)) {
      const id = ref.slice(DEFINITION_REF.length)
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    for (const each of Object.values(value)) countRefs(each, counts)
  }
  return counts
}

const isBareType = (value: unknown): value is { type: string } =>
  isJsonSchema(value) && Object.keys(value).length === 1 && typeof value.type === "string"

// The rewrite zod does itself, lost when a branch was a $ref at the time: anyOf of bare types
// becomes a type list.
const compactTypeUnion = (value: JsonSchema): JsonSchema => {
  const { anyOf, ...rest } = value
  if (!Array.isArray(anyOf) || value.type !== undefined || !anyOf.every(isBareType)) return value
  return { type: anyOf.map((option) => option.type), ...rest }
}

// zod wraps a described $ref in allOf. Once inlined the wrapper says nothing; a $ref keeps it,
// as draft-7 ignores a $ref's siblings.
const mergeSingleAllOf = (value: JsonSchema): JsonSchema => {
  const { allOf, ...rest } = value
  if (!Array.isArray(allOf) || allOf.length !== 1 || !isJsonSchema(allOf[0])) return value
  const inner = allOf[0]
  if (Object.keys(inner).some((key) => key in rest)) return value
  if (inner.$ref !== undefined && Object.keys(rest).length > 0) return value
  return { ...inner, ...rest }
}

const tidy = (value: JsonSchema) => mergeSingleAllOf(compactTypeUnion(value))

const replaceRef = (value: unknown, id: string, target: JsonSchema): unknown => {
  if (Array.isArray(value)) return value.map((each) => replaceRef(each, id, target))
  if (!isJsonSchema(value)) return value
  if (value.$ref === refOf(id).$ref) {
    const { $ref: _ref, ...rest } = value
    return tidy({ ...target, ...rest })
  }
  return tidy(Object.fromEntries(Object.entries(value).map(([key, each]) => [key, replaceRef(each, id, target)])))
}

const definitionsOf = (json: JsonSchema): JsonSchema => (isJsonSchema(json.definitions) ? json.definitions : {})

// zod's reused: "ref" extracts every schema used twice, even a bare {type: "string"} whose
// $ref is longer than the schema. Inlining one definition at a time keeps exactly the ones that
// save bytes, and a recursive one always stays.
export const inlineCheapDefinitions = (json: JsonSchema): JsonSchema => {
  let current = tidy(json)
  for (;;) {
    const definitions = definitionsOf(current)
    const counts = countRefs(current)
    const cheap = Object.entries(definitions).find(([id, definition]) => {
      if (!isJsonSchema(definition) || countRefs(definition).has(id)) return false
      const uses = counts.get(id) ?? 0
      const kept = sizeOf(definition) + sizeOf(id) + 1 + uses * sizeOf(refOf(id))
      return uses * sizeOf(definition) <= kept
    })
    if (!cheap) return current
    const [id, definition] = cheap
    const remaining = Object.fromEntries(Object.entries(definitions).filter(([each]) => each !== id))
    const { definitions: _definitions, ...rest } = current
    const next = replaceRef(
      Object.keys(remaining).length > 0 ? { ...rest, definitions: remaining } : rest,
      id,
      definition as JsonSchema
    )
    current = next as JsonSchema
  }
}

const isEmptySchema = (value: unknown) => isJsonSchema(value) && Object.keys(value).length === 0

const stripNested = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripNested)
  if (!isJsonSchema(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, each]) => !(key === "additionalProperties" && (each === false || isEmptySchema(each))))
      .map(([key, each]) => [key, stripNested(each)])
  )
}

// additionalProperties: {} is the default. Nested additionalProperties: false is left to the
// strict parse, which names the stray key; the root keeps it, so the model sees arguments are strict.
export const stripSchemaNoise = (json: JsonSchema): JsonSchema => {
  const { additionalProperties, ...rest } = json
  const stripped = stripNested(rest) as JsonSchema
  return additionalProperties === false ? { ...stripped, additionalProperties } : stripped
}
