import * as Y from "yjs"
import { SCHEMA_VERSION } from "./schema"

const META_MAP = "meta"

const VERSION_KEY = /^v(\d+)$/

const versionKey = (version: number) => `v${version}`

const versionOfKey = (key: string) => {
  const match = VERSION_KEY.exec(key)
  return match ? Number(match[1]) : null
}

const docSchemaVersion = (ydoc: Y.Doc) => {
  let version = 0
  ydoc.getMap(META_MAP).forEach((value, key) => {
    const keyVersion = versionOfKey(key)
    if (keyVersion !== null && value && keyVersion > version) {
      version = keyVersion
    }
  })
  return version
}

const isNewerSchemaVersion = (ydoc: Y.Doc, supported = SCHEMA_VERSION) =>
  docSchemaVersion(ydoc) > supported

const stampSchemaVersion = (ydoc: Y.Doc, version = SCHEMA_VERSION) => {
  const meta = ydoc.getMap(META_MAP)
  if (meta.get(versionKey(version))) return false
  meta.set(versionKey(version), true)
  return true
}

// Reads the stamps straight from the decoded structs: applying a diff to a
// scratch doc would park every item whose dependencies are not in it.
// Only a key's first write carries its parent and key; later overwrites point
// at the earlier item instead, and that earlier write is where the stamp lands.
const updateSchemaVersion = (updateV2: Uint8Array) => {
  let version = 0
  for (const struct of Y.decodeUpdateV2(updateV2).structs) {
    if (!(struct instanceof Y.Item)) continue
    const parent: unknown = struct.parent
    if (parent !== META_MAP || struct.parentSub === null) continue
    const keyVersion = versionOfKey(struct.parentSub)
    if (keyVersion === null || keyVersion <= version) continue
    const [value]: unknown[] = struct.content.getContent()
    if (value) version = keyVersion
  }
  return version
}

export {
  docSchemaVersion,
  isNewerSchemaVersion,
  META_MAP,
  stampSchemaVersion,
  updateSchemaVersion,
  versionKey,
}
