import { BadRequestError } from "@knight-os/core/errors"
import {
  DOCUMENT_FRAGMENT,
  deriveContentFromYDoc,
  docSchemaVersion,
  replaceTitleInDoc,
  type EditorContent,
} from "@knight-os/editor-core"
import * as Y from "yjs"

const emptyUpdateV2 = () => {
  const ydoc = new Y.Doc()
  const update = Y.encodeStateAsUpdateV2(ydoc)
  ydoc.destroy()
  return update
}

// An owner with no rows still answers with an update a client can apply.
export const mergeUpdatesV2 = (updates: readonly Uint8Array[]) =>
  updates.length === 0 ? emptyUpdateV2() : Y.mergeUpdatesV2([...updates])

export const diffUpdatesV2 = (updates: readonly Uint8Array[], stateVector: Uint8Array) =>
  updates.length === 0 ? emptyUpdateV2() : Y.diffUpdateV2(mergeUpdatesV2(updates), stateVector)

export const decodeValidUpdateV2 = (bytes: Uint8Array) => {
  if (bytes.length === 0) throw new BadRequestError("Invalid content update.")
  try {
    return Y.decodeUpdateV2(bytes)
  } catch {
    throw new BadRequestError("Invalid content update.")
  }
}

export const decodeValidStateVector = (bytes: Uint8Array) => {
  if (bytes.length === 0) throw new BadRequestError("Invalid state vector.")
  try {
    return Y.decodeStateVector(bytes)
  } catch {
    throw new BadRequestError("Invalid state vector.")
  }
}

const withDoc = <T>(updates: readonly Uint8Array[], read: (ydoc: Y.Doc) => T) => {
  const ydoc = new Y.Doc()
  try {
    if (updates.length > 0) Y.applyUpdateV2(ydoc, mergeUpdatesV2(updates))
    return read(ydoc)
  } finally {
    ydoc.destroy()
  }
}

export const deriveContentFromUpdates = (
  updates: readonly Uint8Array[]
): { derived: EditorContent | null; schemaVersion: number } =>
  withDoc(updates, (ydoc) => ({
    derived: deriveContentFromYDoc(ydoc),
    schemaVersion: docSchemaVersion(ydoc),
  }))

export const buildReplaceTitleUpdate = (existingUpdates: readonly Uint8Array[], title: string) =>
  withDoc(existingUpdates, (ydoc) => replaceTitleInDoc(ydoc, title))

const elementsNamed = (ydoc: Y.Doc, nodeName: string) =>
  [
    ...ydoc
      .getXmlFragment(DOCUMENT_FRAGMENT)
      .createTreeWalker((node) => node instanceof Y.XmlElement && node.nodeName === nodeName),
  ].filter((node) => node instanceof Y.XmlElement)

// Lines and @-mentions of copied activities point at their copies; every other link stays.
export const buildCopiedContentUpdate = (
  updates: readonly Uint8Array[],
  copyIds: ReadonlyMap<string, string>
) =>
  withDoc(updates, (ydoc) => {
    for (const element of elementsNamed(ydoc, "activity")) {
      const activityId = element.getAttribute("activityId")
      const copiedId = typeof activityId === "string" ? copyIds.get(activityId) : undefined
      if (copiedId) element.setAttribute("activityId", copiedId)
    }
    for (const element of elementsNamed(ydoc, "mention")) {
      const targetId = element.getAttribute("targetId")
      const copiedId =
        element.getAttribute("targetKind") === "activity" && typeof targetId === "string"
          ? copyIds.get(targetId)
          : undefined
      if (copiedId) element.setAttribute("targetId", copiedId)
    }
    return Y.encodeStateAsUpdateV2(ydoc)
  })
