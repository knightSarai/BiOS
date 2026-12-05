# bios mobile: how it's built

Status: **draft for approval**, revision 12, 2026-12-05. Nothing is built. Read [README.md](README.md) and [ui.html](ui.html) first; this file is the engineering behind them. Desktop is parked, so §11 now owns the shared layer.

Revision 12 (Gemini's round-3 review): a split keeps the key on the first half; type-ahead across Enter stays in the current view and focus moves once (the focus holder is only for divider, drawing and diagram selections); journal drains close a segment instead of truncating in place.

Revision 11 (after council round 3):
- **The version gate reads incoming diffs directly** (a scratch doc parks them and reads empty), writes its key inside the binding's transaction so the first edit stays undoable, and an older app never writes a newer document's derived fields.
- **Row keys survive undo, redo and Move up/down** through a retired-id map and the restored selection.
- **Only Android ends an idle composition itself,** and never for CJK keyboards; iOS never does.
- **Not saved shows at once when a journal append fails,** and Close anyway is spelled out.
- Dropped: deterministic drain ids (Yjs already ignores a replayed row) and the read-only renderer's derivation. Copy all moves to M4.

Revision 10 (after council round 2):
- **Rows keep their own keys,** because the binding re-creates a block's Y element on Turn into, `- `, Indent and Outdent.
- **The version gate** also checks every incoming diff before it reaches an open document, and records versions as grow-only keys.
- **Composition:** `onCompositionEnd`, actions that wait for it, a two-party rebase per block, and a 1 s idle finish.
- **The journal** is a native queue off the JS thread, drained on a debounce into merged rows with deterministic ids, and drained at workspace open.
- **Daily notes follow desktop SL4 as written** (Knight's decision for the web port, 2026-12-05): the title stays editable, and a renamed or moved note stops being today's. M-SL1's date keys and DN-1 are withdrawn.
- The top bar shows **Read-only** and **Not saved** (ui.html §10).

Revision 9 (after council round 1) rewrote §4.3–§4.7 and the M1 bars: the web's own Yjs binding runs headless, every non-remote update is saved through a journal, edits carry sequence numbers, rows are flat, a schema-version gate protects newer documents, and Undo/Redo and paste are defined.

Revision 8 changes, against revision 7:
- **The editor is native** (Knight picked option A). §4 is new. The Expo DOM component, the WebView bridge and the `contentRevision` signal are gone.
- **The first milestone is a prototype on real phones:** the editor plus a minimal sync loop (§9).
- **The shared layer is owned here** (§11). M-SL6 moves derivation onto the shared editor core.
- **Screens and operator choices moved to `ui.html` and the README.** This file keeps only how they are built.

---

## 1. Scope

As README "What you get": capture, track and write, with documents first-class. Left out of the first version:
- type, field and status-name editors;
- workspace settings and admin;
- drawing and diagram editing;
- media, which needs its own storage and sync design;
- widgets.

---

## 2. Navigation

Screens and the operator choices are in [ui.html](ui.html) §1–§3. With five tabs, the workspace square at the top left of every tab root opens Settings, Switch workspace and Sign out; with option D, the menu does.

### Option D: icon bar with a menu (like Linear; ui.html §2 D)

Knight showed Linear's phone bar: three icons, a ⌃⌄ button that opens every place, and New in its own circle.
- **Built with `expo-router/ui` custom tabs, not `NativeTabs`.** The custom tabs are unstyled: "a `TabTrigger` is an unstyled `<View>` that will switch tabs when pressed" ([custom-tabs]). `NativeTabs` can hide labels (`Label hidden`) and has a separate iOS 26 search button (`role="search"`), but documents no way for a button to open a menu ([native-tabs]).
- **All five places stay tabs.** The bar draws three `TabTrigger`s, Today, Activities and Notebook. The menu's rows are `TabTrigger`s too (`asChild`), so Goals and Areas keep their own stacks, and NR1's shared routes are unchanged. While Goals or Areas is open, the ⌃⌄ button is highlighted.
- **⌃⌄ and New are plain `Pressable`s** in our own bar view. ⌃⌄ opens the menu: workspace switcher on top, a gear for Settings, the five places and Search. New makes what belongs to the screen (my pick; README decision 1): an activity on Today (due today) and Activities, a goal on Goals, an area on Areas, a document in the open folder on Notebook, an activity or document in a goal or area by its open tab, a sub-activity on an activity, a document in the same folder on a document (hidden while typing). The alternatives are a menu of all four, or always an activity. The top-left workspace square and the top-bar New go away. That a custom bar can hold non-trigger buttons is inferred from the docs, not stated, so M2 checks it first.
- **Looks:** iOS 26 draws the bar and circle with `expo-glass-effect`'s `GlassView`, which "is only available on iOS 26 and above. It will fallback to regular `View` on unsupported platforms" ([glass-effect]). Older iOS and Android get the same translucent pill as the mockups.
- **Cost against five native tabs:** the bar is ours to maintain. The native tab bar's free behaviour (liquid-glass motion, minimise on scroll, the system's accessibility labels) has to be done by hand or skipped. The running bar is then our React Native bar on every platform, as it already is on Android.

### The running bar

While a timer runs, a bar sits above the tab bar on every tab. It shows status, step, clock and **Pause**; tap it for the full-screen timer.
- **iOS 26:** this is `NativeTabs.BottomAccessory` ([router-v55]). With option D it is our own bar, as on Android.
- **Older iOS** (SDK 57 supports iOS 16.4 and later, [sdk57-support]): the same React Native bar as on Android. M2 checks it on iOS 18.
- **Android:** the same bar, drawn in React Native with a fixed inset. The tab bar height can't be measured on Android ([native-tabs]).
- **Only one timer runs at a time,** so the bar never has to choose. Starting another timer pauses the running one, as on the web. Two devices that start different timers offline are reconciled after a pull (M-SL5).
- **The bar hides on the activity that owns the running timer,** because that screen's Timer row already shows the same clock and Pause (ui.html §6).

### Opening an item from anywhere: options

You can open MUS-14 from Activities, a Goal, an Area, a mention, Today or the running bar.

- **NR1. Shared routes across tabs (recommended, mocked).** The detail screens are defined once in a group shared by every tab ([shared-routes]). Opening MUS-14 from the Goals tab pushes it inside the Goals tab, so the tab bar and the running bar stay visible.
  - With the tab bar always there, detail screens have no pinned bottom button. **New** sits in the navigation bar, as on the tab roots, and on Goal and Area it follows the open tab: New activity or New document.
  - Whether array groups work under `NativeTabs` is unverified, so M2 checks it first.
- **NR2. Detail screens on the workspace stack, above the tabs.** Simplest to build. The tab bar and the running bar are hidden while a detail is open.

### Route tree (expo-router: the files are the routes; nothing is generated)

```
apps/mobile/src/app/
  _layout.tsx                    Stack; Stack.Protected (see §7)
  sign-in.tsx
  workspaces.tsx
  [workspace]/
    _layout.tsx                  Stack hosting modals over the tabs
    (tabs)/_layout.tsx           NativeTabs + BottomAccessory (option D: expo-router/ui Tabs + our bar)
    (tabs)/(today,activities,goals,areas,notebook)/   shared group (NR1)
      today.tsx  activities.tsx  goals.tsx  areas.tsx  notebook.tsx   tab roots
      activity/[activityId].tsx  goal/[goalId].tsx  area/[areaId].tsx
      folder/[folderId].tsx      document/[documentId].tsx
    new/[kind].tsx               formSheet: activity | goal | area | document
    timer/[activityId].tsx       fullScreenModal
    drawing/[documentId]/[drawingId].tsx   fullScreenModal (view)
    settings.tsx                 modal
```

### Sheets vs pages

- **Pushed pages:** activity, goal, area, folder, document.
- **Form sheet routes:** New activity / goal / area / document, each with Cancel and Create.
- **Picker sheets** (status, type, area, goal, parent, target month, filters):
  - in-screen sheets, open state held in a Jotai atom;
  - they return a value to the screen that opened them, which a route can't do cleanly;
  - the sheet component is decision U-4.
- **Due date:** the platform date picker.

### How each screen renders

- **Lists and properties** are native React Native views over the local database.
- **Text** (Today, documents, an activity's title and description) is the native block editor (§4).
- **On an activity,** the property rows come first and the editor follows inline (decision 6). The title is the document's first block, as on the web.
- **Rename** writes the title block through the editor core's commands in a short-lived session, so it works without the document open.
- **Empty states** use the web's wording with no extra text. Lists read the local database, so after the first download nothing shows a loading spinner.

---

## 3. UI stack

| Rule (CLAUDE.md) | On mobile |
| --- | --- |
| Tailwind | Tailwind v4 through Uniwind (U-1) |
| Base UI | There is no Base UI for React Native ([base-ui]). The headless equivalent is `@rn-primitives`, added as copy-in components with the React Native Reusables CLI through pnpm (U-2) |
| Jotai for UI state, no Context, no useState | Same; Jotai runs on React Native unchanged ([jotai-rn]). Inputs are uncontrolled (`defaultValue`) and commit on `onEndEditing`, as the web's `CommitInput` does |
| TanStack Query | Same, over the in-process `dataRouter` (§8). `focusManager` is wired to AppState and `onlineManager` to `expo-network` once at module level, not in effects ([tq-rn]). Local queries and mutations use **`networkMode: 'always'`**; otherwise the default mode pauses them in airplane mode, even though they only touch SQLite ([tq-network]) |
| React Compiler | `experiments.reactCompiler: true` ([compiler]) |
| Icons | `lucide-react-native`, as the web uses lucide ([lucide-rn]) |

Platform:
- Expo SDK 58 is current, with React Native 0.88 ([sdk58]).
- The New Architecture is always on from SDK 55 ([new-arch]).
- §10 flags a Turso build problem on SDK 58. On SDK 57, native tabs import from `expo-router/unstable-native-tabs` ([native-tabs]).

### U-1. Tailwind layer

| Option | Tailwind | State | Notes |
| --- | --- | --- | --- |
| **Uniwind free (recommended)** | v4 | 1.14, MIT | Same `@theme` tokens as `apps/web/src/styles.css`, the `dark:` variant, system theme ([uniwind], [uniwind-theme]) |
| NativeWind v4 | v3 | 4.2.7 | Tokens diverge from the web's v4 |
| NativeWind v5 | v4 | 5.0.0-rc.1 | Its docs say it is "not intended for production use" ([nativewind-v5]) |
| Uniwind Pro | v4 | $99/seat/yr | Not needed to start ([uniwind-pricing]) |

### U-2. Primitives

| Option | Fit |
| --- | --- |
| **React Native Reusables + `@rn-primitives` (recommended)** | shadcn-style copy-in over headless primitives, with Uniwind support ([rnr], [rn-primitives]). Same model as the web's shadcn + Base UI |
| HeroUI Native | Styled npm library on Uniwind; needs `HeroUINativeProvider` at the root ([heroui]) |
| gluestack-ui v5 | Copy-in; its BottomSheet and Tabs are alpha ([gluestack]) |
| Tamagui | Its own styling system, not Tailwind ([tamagui]) |

### U-3. Native controls

- **Recommended:** `@expo/ui` ([expo-ui]) only for:
  - the due-date picker;
  - the Live Activity views, where it is required (§5).
- Target month is a picker sheet with a list of months. I found no month-and-year mode in `@expo/ui`.
- **Alternative:** React Native Reusables for the pickers too. One look on both platforms; less native.

### U-4. Sheets

Every sheet holds React Native content: Uniwind-styled rows from React Native Reusables.

| Option | Notes |
| --- | --- |
| **TrueSheet for pickers + expo-router `formSheet` for New (recommended)** | Both are native and host React Native views. We draw the Cancel/Create header ourselves, since Android form sheets have no header ([modals], [truesheet]). In New activity, a picker opens over the form sheet; M2 checks that nesting on iOS, and if it fails, the fallback is "TrueSheet for both" |
| TrueSheet for both | One sheet system; New screens aren't routes |
| `@expo/ui` BottomSheet for pickers | Native, but React Native Reusables rows would sit inside a SwiftUI or Compose host (unverified) ([expo-ui]) |
| @gorhom/bottom-sheet | JS and Reanimated; its docs still say Reanimated 1–3 ([gorhom]) |

---

## 4. The editor: native blocks over a shared headless core (option A)

Knight picked A "for now" (2026-12-05). This section is how A is built. B and C are only fallbacks (README, "If the editor prototype fails"). Revisions 9–11 rewrote §4.3–§4.7 after council rounds 1–3.

### 4.1 What the research settled

| Question | Finding | Consequence |
| --- | --- | --- |
| Do ProseMirror's model, state, transform and commands need a DOM? | No. `prosemirror-model` says "you do not need to have a DOM implementation loaded" ([pm-ref]). Only `DOMParser`/`DOMSerializer` touch `document`. `prosemirror-commands` guards `navigator` and takes an optional view ([pm-commands]) | The web's schema and commands run unchanged in Hermes |
| Do input rules work without a view? | The rule logic is DOM-free, but the plugin only fires from the view's `handleTextInput` and `compositionend` ([pm-inputrules]) | A small driver runs the same rules on committed native text |
| Can the web's Yjs binding run without a DOM? | Yes. A council probe (Node, no DOM) drove the real `ySyncPlugin` and `yUndoPlugin` through a ten-line view shim (`state`, `dispatch`, `hasFocus`, the plugin view's `update`). Two docs converged, the selection survived a remote change, and undo restored the cursor. `yXmlFragmentToProseMirrorRootNode` can't stand in, because it builds a fresh mapping on every call ([y-pm-lib]) | Mobile runs the **same** binding code as the web (§4.3), not a re-implementation |
| What happens to content the binding can't read? | `createNodeFromYElement` catches a schema failure and **deletes** that Y element, with origin `ySyncPluginKey` ([y-pm-sync], lines 804–809 in 1.3.7) | An older app must never write to a document from a newer schema (§4.3, version gate) |
| Yjs on Hermes? | `new Y.Doc()` needs `crypto.getRandomValues`. lib0's `react-native` export points `lib0/webcrypto` at `isomorphic-webcrypto` (last published 2022, depends on deprecated `expo-random`), and Metro honours package exports by default since SDK 53 ([lib0-pkg], [lib0-93], [sdk53]) | Polyfill `getRandomValues` and `randomUUID` with `expo-crypto`; a Metro `resolveRequest` sends `lib0/webcrypto` to a shim. No published Hermes benchmarks: M1 measures |
| Can React Native's `TextInput` be the block view? | A controlled `TextInput` whose attributed text is reassigned cancels Japanese composition on iOS (RN [#58807], open on 0.87.1; [#56463] closed stale; fix PR [#56082] unmerged). Setting selection from code jumps on iOS and is ignored on Android under Fabric ([#54163]). `onKeyPress` sees soft-keyboard keys only on Android ([rn-textinput]) | No. M1 spends half a day reproducing these on the target SDK, nothing more |
| Can `react-native-enriched-html` (v1.3.0) be the block view? | It is native and New-Architecture only, but deliberately uncontrolled: `setValue(html)` and whole-value events, with no deltas ([enriched-core]). A controlled `value` was closed as not planned ([enriched-458]). No nested lists ([enriched-limits]). Open IME bugs with Samsung and SwiftKey ([enriched-734]) | Not usable behind our document model |
| Has anyone shipped one native input per block in React Native? | `react-native-blocks` is plain text, work in progress ([rn-blocks]). WordPress's native per-block editor (Aztec) is archived; its successor is a WebView ([gb-mobile]) | No library to adopt. We own a small native view per platform |

### 4.2 The pieces

```
packages/editor-core          no DOM; runs in the browser, Electron, Node and Hermes
  schema.ts                   nodes and marks as today, minus parseDOM/toDOM; SCHEMA_VERSION
  keymap.ts                   today's Enter/Backspace chains + editorBaseKeymap + the web's
                              Enter-opens-selected-embed, as plain Commands, in the web's exact order
  commands.ts input-rules.ts  today's commands and rules; runRules(state, committedEdit)
  block-ids.ts block-catalog.ts links.ts outline.ts mention-index.ts mention-trigger.ts
  activity-commands.ts activity-undo.ts document-content.ts diagram-previews.ts drawing-ids.ts
  multi-block.ts              commands over a non-contiguous set of block ids (Select mode)
  binding.ts                  ySyncPlugin + yUndoPlugin behind a headless view shim (§4.3)
  clipboard.ts                text and bios-slice serialisation for copy and paste, no DOM

apps/web/src/editor           the view: parseDOM/toDOM attached to the core schema, node views,
                              popups, drag. Behaviour unchanged

apps/mobile/src/editor
  session.ts                  one per open document: Y.Doc, EditorState, journal, save queue
  BlockEditor.tsx             the document as one flat list of rows (§4.5)
  native/BlockTextView        Fabric component: Swift over UITextView, Kotlin over AppCompatEditText,
                              C++ shadow node for measuring (§4.5)
```

- **One schema, two views.** The web view attaches `parseDOM`/`toDOM` to the core's node specs, so both write the same documents by construction. A shared fixture test loads every block and mark through both.
- **Moving the modules out of `apps/web`** is mechanical. They already import only ProseMirror and the schema. The DOM parts (`mount-editor.ts`, node views, mention popup, Mermaid rendering) stay in the web.

### 4.3 A document session (in Hermes)

1. **Version gate.** App-store review lags web deploys, so an old app will meet nodes it can't read, and the binding deletes what it can't read. The gate:
   - `packages/editor-core` exports `SCHEMA_VERSION`. It is bumped only for a change an older app can't read (a new node, mark or attribute rule), because every bump makes the documents the web then touches read-only on older phones.
   - **Recording.** On its first content edit to a document, every host sets `meta['v<SCHEMA_VERSION>'] = true` in the document's `Y.Map('meta')` if it isn't set yet, inside the binding's own transaction (origin `ySyncPluginKey`: around the plugin view's update on mobile, around `dispatchTransaction` on the web, `mount-editor.ts`). The edit stays undoable, and since the `UndoManager`'s scope is the fragment, undo never removes the key. One key per version makes the record grow-only, so a concurrent older writer can't lower it. A document's version is its highest `v` key. **The web side ships before M1's sync loop,** or web documents never carry the key.
   - **At open,** `meta` is read on the loaded doc before `initProseMirrorDoc`.
   - **Before every remote diff or journal replay reaches an open session,** the update itself is decoded (`Y.decodeUpdateV2`) and its items (`Y.Item` structs only) are searched for a `meta` entry whose key matches `v<N>`. Applying a diff to a fresh scratch doc doesn't work: its items depend on earlier entries from the same client, so Yjs parks them and `meta` reads empty. Grow-only keys are written with no left neighbour, so each one carries its parent's name and the decode finds it.
   - **If the document is newer than the app,** the binding is detached **before** the update reaches the bound doc. The session becomes read-only: no binding, no seed, no saves. Edits already acknowledged stay saved, and the session's journal still drains and pushes.
   - **Read-only documents** render as plain text per block, by walking the `Y.XmlFragment` directly. `initProseMirrorDoc` is never called on them, since it would run the deleting code. Their rows show the stored title and excerpt, which the newer host wrote.
   - **Derived fields.** An app behind a document's version never writes that document's title, excerpt or mentions, in a session, a journal drain or a reconcile (§6, M-SL6). Deriving through the core would drop the unknown nodes and push a worse result.
   - **What you see:** the word **Read-only** in the top bar; tapping it opens a sheet, "Edited with a newer bios. Update to edit it.", with **Update** (ui.html §10).
2. **Open.**
   - `content.load(owner)` gives the merged update, applied to a fresh `Y.Doc` with origin `LOAD`. `seedDocument(ydoc)` runs first when the fragment is empty, as `mount-editor.ts` does, also with origin `LOAD`, so opening an empty document saves nothing. (The seed is deterministic, so every device writes the same bytes.)
   - `initProseMirrorDoc` gives the doc and its mapping. The mapping is passed to `ySyncPlugin(fragment, { mapping })`, as `mount-editor.ts` does.
   - The state is created with the core's view-free plugins: block ids, drawing ids and the binding.
3. **The binding is the web's own.**
   - `binding.ts` mounts `ySyncPlugin(fragment)` and `yUndoPlugin()` and gives them a headless view shim: `state`, `dispatch`, `hasFocus`, and the plugin view's `update` called after each dispatch.
   - Local transactions are written to Yjs by `updateYFragment`. Remote ones are applied by the plugin's own `_typeChanged`, which keeps its persistent mapping and restores the selection through relative positions.
   - All of this is private API in y-prosemirror. The exact version is pinned on web and mobile and upgraded together, behind `binding.ts` and its convergence tests.
   - **Fallback, if the shim misbehaves on device:** port `_typeChanged`'s incremental invalidation (drop changed types from the persistent meta, rebuild with `createNodeFromYElement` against the same meta) into `binding.ts`.
4. **Saving: everything that isn't remote.** Every `updateV2` whose origin is not `REMOTE` or `LOAD` is saved. That includes typing, undo and redo (origin: the `UndoManager`), the binding's local writes and schema repairs (`ySyncPluginKey`) and plugin-repaired block ids. Saving has two steps:
   - **The journal.** Each update is handed to a native serial queue, off the JS thread, which `write()`s it to a per-document append-only journal. Records are framed with length and CRC, so a torn tail is detected and dropped. `fsync` is batched within about 100 ms.
     - A killed process loses nothing that was written, because it is in the OS page cache. `fsync` only covers power loss.
     - No database lock is involved. This is what meets the 300 ms kill bar while a slow pull holds the lock (§6).
   - **The database.** The journal is drained into `content_updates` on a debounce: 1 s after typing stops, at most every 5 s, before every push and when the app goes to the background.
     - A drain first closes the active journal segment on the native queue, so new keystrokes go to a fresh segment while it works. It merges the closed segment's records into one row (`mergeUpdatesV2`), writes the row, and deletes the segment once the write commits. Nothing is ever truncated in place.
     - A crash between the write and the delete replays the segment into a second row. Yjs ignores the repeated content, and compaction removes it.
     - A document typed offline is then a few hundred rows, not tens of thousands.
   - **At workspace open,** before the first push, every journal is drained, and derived fields are re-derived for the documents it touched. A kill followed by a relaunch to a different screen still syncs the edit.
   - **Journals count as local changes** for Sign out's warning. They are deleted with the workspace on Remove from this phone and No access.
   - **Not saved.** The native queue reports append and `fsync` errors. When a journal append fails (storage full or failing), updates are held in memory and retried, and the document's top bar shows **Not saved** at once. Three failed drains show it too.
     - Tapping it opens a sheet, "Changes couldn't be saved on this phone", with **Retry**. Leaving the document offers **Close anyway** (ui.html §10).
     - Close anyway keeps what reached the journal, to be retried at the next workspace open, and discards edits that never did.
5. **Remote rows.** After a pull, every open session calls `content.diff(stateVector)` and applies the result with origin `REMOTE`. The binding updates the state. The block list re-renders only rows whose node changed (§4.5).
6. **Embeds have their own maps.** The session also observes `drawings` and `diagramPreviews`. A web change to a drawing or a diagram's picture refreshes that row even when the fragment is unchanged. Deleting a diagram calls `pruneDiagramPreviews`, as the web does.
7. **Derived fields.** The title, excerpt and mentions are written from the in-memory document on a 500 ms debounce and on close or background, as the web does today. They are not written inside each keystroke's save.
8. **Undo.**
   - `yUndoPlugin` tracks only this session's changes, as on the web. `activity-undo.ts` runs as on the web, so undoing Create activities removes the activities it made. One Select-mode action is one undo entry, even across several runs.
   - **iOS:** the text view's `undoManager` is a subclass that forwards to the session and reports `canUndo` and `canRedo`, so shake, three-finger undo and ⌘Z on a hardware keyboard all go to the session.
   - **Android** has no system undo, so the bar carries Undo and Redo on both platforms (README decision 16).
9. **Versions.** Yjs stays on v13 and y-prosemirror on 1.3.x. v14 (`@y/prosemirror` 2.0 beta) is a separate, all-hosts decision ([y-versions]).

### 4.4 The native block view

**What is a block view.**
- Every leaf textblock is one `BlockTextView`: title, paragraph, heading, code block.
- Inline atoms (mention, activity) are attachment characters, `U+FFFC`. `hard_break` is `U+2028`.
- All offsets are **UTF-16 code units** on both sides: `NSRange` on iOS, `CharSequence` indices on Android, JavaScript strings in the core.

**Contract** (Fabric component):

| Direction | Name | Payload |
| --- | --- | --- |
| props | `runs` | `[{ text, marks } \| { atom: 'mention'\|'activity', key, marks } \| { hardBreak: true }]`. Marks: `strong`, `em`, `strike`, `code`, `{ link: href }`. Lossless: the runs round-trip to the block's ProseMirror content |
| props | `atoms` | resolved display per atom key: status, activity key and title, or document title. Updated without touching `revision` |
| props | `revision`, `ackedEditSeq` | the model version these runs represent, and the last native edit they include |
| props | `kind`, `depth`, `checked`, `placeholder`, `editable` | style and state. Natural (first-strong) text direction, matching the web's `dir="auto"` |
| props | `typingMarks` | the marks the next typed character gets; sent on **every** selection change, so a non-inclusive `link` and `code`'s `excludes` behave as on the web |
| command | `focus(at)`, `select(from, to)`, `commitComposition(token)` | imperative |
| event | `onEdit` | `{ editSeq, baseRevision, from, to, text, composing, lengthAfter, hashAfter }` |
| event | `onSelection` | `{ editSeq, from, to, caretRect }` |
| event | `onCompositionEnd` | `{ editSeq, token? }`: composition ended, with or without a text change (iOS `markedTextRange` → nil; Android composing span removed) |
| event | `onBoundaryKey` | `{ editSeq, key: 'enter' \| 'backspaceAtStart' \| 'deleteAtEnd' \| 'backspaceAfterAtom' \| 'deleteBeforeAtom', at }` |
| event | `onAtomPress`, `onLinkPress` | `{ key, part: 'status' \| 'title' }`, `{ href }` |
| event | `onPaste` | `{ text, biosSlice? }` |

**The protocol.**
- **Native always reports what it shows.** Every change is an `onEdit` with a monotonic `editSeq`, including edits during composition (`composing: true`). Android keyboards hold a composing span on every word, even in English, so holding edits would leave the model a word behind.
- **The core applies every edit.**
  - **Composing edits** update the model and any open `@` or `/` list's query, as the web's mention state follows every transaction.
  - **Committed text only:** opening a list and input-rule rewrites. They run on a committed `onEdit` and on `onCompositionEnd`, which covers keyboards that commit a word with no text change.
- **Rebasing (two-party OT, per block).** The core keeps, per focused block, a log of the changes it made that native hasn't seen: rule rewrites, bar commands, remote changes.
  - When a native edit arrives, each logged change is transformed past it, and the edit is transformed past the logged changes made after its `baseRevision`.
  - Local changes take their offsets from ProseMirror's step maps, which are UTF-16 exact for text, atoms and hard breaks (each 1 unit).
  - Remote changes take a minimal UTF-16 diff between the block's text before and after. A block with chips or hard breaks is several Yjs children, so the block text is the unit, not one `Y.XmlText`.
  - After a rebase or rewrite, the core pushes runs with `revision + 1` and `ackedEditSeq` = the last edit applied.
- **Native accepts runs** only when they include its latest edit (`ackedEditSeq >= lastSentEditSeq`) **and** it isn't composing.
  - During fast typing, runs are dropped until a push covers the newest edit. The core re-pushes after each applied edit until one lands, so a remote change or restyle shows while typing continues, not only at a pause.
- **Composition is never interrupted by the model.**
  - Remote changes for the composing block wait in the core.
  - **Gboard** keeps a word composing under an idle caret, which would hold remote changes back. On Android only, when a runs push for that block has been rejected, the view has been composing for about 1 s with no edit, and the keyboard isn't a CJK or transliterating one, native ends the composition itself: `BaseInputConnection.removeComposingSpans` plus `InputMethodManager.updateSelection(…, -1, -1)`. The waiting runs then apply.
  - **iOS never ends a composition itself.** Marked text there means conversion is in progress, and committing it early would commit unconverted kana. The same holds for CJK keyboards on Android.
- **User actions wait for composition to end.** A bar button, a mention pick or Select calls `commitComposition(token)`. The core runs the action only after `onCompositionEnd` with that token arrives, and after every edit up to its `editSeq` is applied. If the view wasn't composing, the event comes back at once.
- **Runs are applied as a minimal diff** to the text storage, never a full `setText`, so the platform keeps the caret and Android doesn't restart input. In repeated characters ("aa" → "aaa") the diff is ambiguous, so it is biased away from native's caret and composing range.
- **Drift check.** `onEdit` carries the block's length and a hash after the edit. When native isn't composing and the edit's `baseRevision` is current, a mismatch makes the core re-push runs.
- **When the edit's block is gone.**
  - If a remote change deleted the block being typed in, the edit is dropped and focus moves to the nearest surviving block. This matches the web, where a concurrent delete wins.
  - If the block was merged into another, the edit lands at its mapped position there, and the caret follows.

**Text that isn't plain typing.**
- **Newlines** inside a committed edit (dictation's "new line", paste, `commitText("\n")`) are split into the text before, an Enter, and the text after. In code blocks they stay text.
- **Pasted `U+FFFC`** is stripped.
- **Copy inside a block** is overridden: plain text without `U+FFFC`, plus a private `bios-slice` pasteboard type holding the ProseMirror JSON. Pasting between bios documents is then lossless, including drawing snapshots. Paste from other apps is plain text in v1. Lines become paragraphs; nothing parses HTML.
- **Smart dashes are off** in every block, so the web's `---` divider rule fires.
- **Autocorrect, auto-capitalisation and smart quotes are off** in code blocks and inside inline code.

**Keys.**
- Native intercepts a typed newline, Backspace at offset 0, forward delete at the end, and Backspace right after (or forward delete right before) an atom, and sends `onBoundaryKey`.
- **Type-ahead across a boundary.** After Enter, Backspace-at-start or forward-delete-at-end, the view keeps focus in a boundary-pending state. Text typed before the command's result is ready is buffered there, not added to its own text, and forwarded as edits tagged with the boundary's `editSeq`, applied at the command's resulting selection. Focus then moves once, straight to the target row: a new row claims it on mount, and a row that is already mounted (the one above after a merge, the body after the title's Enter) takes it through `focus(at)`. The caret lands after the buffered text.
- **Android:** many keyboards delete through `InputConnection.deleteSurroundingText`, and some (Samsung Keyboard, SwiftKey) send nothing at offset 0 or in an empty field. The view overrides `deleteSurroundingText` and `sendKeyEvent`. If that isn't enough on a named device, it keeps a hidden zero-width sentinel at offset 0, excluded from all offsets.
- **The core runs the web's full chain in the web's order:** the open mention or slash list first, then `keymap.ts` (title Enter, split list item, reset at start), then `editorBaseKeymap` (`liftEmptyBlock`, `splitBlock`, `joinBackward`, `selectNodeBackward`, `newlineInCode`).
- **Every command's resulting selection** becomes one of three states:
  - **focus block X at offset N**;
  - **atom selected inside its block:** a mention or activity chip, drawn highlighted in the same text view. A second Backspace deletes it, typing replaces it inline, and Enter opens it, as on the web;
  - **block selected:** a divider, drawing or diagram, drawn highlighted. The keyboard stays up through the focus holder (§4.5). Backspace deletes it, typing starts a paragraph after it, and Enter opens a drawing full screen.

### 4.5 Rows, focus and measuring

- **One flat list of rows.** Every leaf block, divider, drawing and diagram is a sibling row. Depth, bullet, number, checkbox, quote bar and disclosure are **props** on the row, not parent views.
  - Indent, Outdent, Turn into, `- ` and a remote wrap change props; they never move a view to a new parent. Re-parenting would unmount the focused view and drop the keyboard and composition.
- **Row identity is a session-owned row key,** never the Y element. The binding deletes and re-creates a block's Y element whenever its type changes or it moves (Turn into, `- `, Indent, Outdent), and `turnInto` drops the block-id attribute.
  - The title's key is `title`.
  - **Local transactions** carry keys through `tr.mapping`. Wrap, lift, sink and type changes keep the key, so the focused view stays mounted. A split keeps the key on the first half and gives the second half a new key, so the row above never remounts and the title keeps `title` on the title's Enter. Focus then moves to the second half as above.
  - **Every other transaction** (remote changes, undo and redo, which come back through the binding, and Move up/down, a replace that `tr.mapping` reports as a delete) matches in order: surviving Y element, then block id, then a map of retired block ids to row keys (Turn into drops the id, and undo brings the old one back), then, for undo and redo, the restored selection naming the focused row. New keys go only to blocks that are really new.
  - Select mode's ticks and the pending-focus token use row keys too.
- **A plain `ScrollView`, not a recycling list.** Recycling a focused native text view breaks composition and focus.
  - Rows far off screen render as plain `Text` and become a `BlockTextView` before they scroll in. The focused row never swaps.
  - M1 sets the thresholds.
- **Focus handoff.**
  - A pending-focus token names the row that should take focus. That row claims first responder **on mount, before** the old one resigns.
  - A hidden 1×1 focus holder keeps the keyboard up only while no text block holds the selection: a selected divider, drawing or diagram, or a focused block deleted by a remote change. It has the same input traits and language as the block views, so the keyboard layout doesn't change.
  - **Android:** no explicit `restartInput`, ever. Inside one block (typing, remote changes, Turn into, `- `, Indent, Outdent) the input connection stays the same. Moving between blocks gives Android's normal focus handoff, once per Enter or merge; M1 measures what it does to shift state and suggestions.
- **Measuring.** Each `BlockTextView` measures its text in a C++ shadow node, so Yoga lays out a wrapping line in the same frame and rows below don't jump. A plain `Text` row and a `BlockTextView` measure the same, so swapping one for the other moves nothing.
  - Expo Modules views have no measure function, so this is a hand-written Fabric component. M1 confirms this, or finds that an Expo Module can host a custom shadow node.
- **Activity pages.** The property rows sit in a slot between the title row and the first body row, as on the web.
- **Keyboard.** The bar is pinned above the keyboard, and the focused row scrolls into view above it. `react-native-keyboard-controller`'s sticky view is the candidate; unverified, M1.

### 4.6 Select mode

- **Within a block,** selection is the platform's own, with its menu, copy (§4.4) and paste.
- **The long-press menu** gets one custom item, **Select** (iOS `UIEditMenuInteraction`, Android `ActionMode`). It switches to block selection (ui.html §9): circles in the gutter, tap to tick.
- **Actions:** **Create activities**, **Turn into**, **Copy**, **Delete**.
  - They run through `multi-block.ts`, which resolves the ticked rows by identity at action time and acts on each contiguous run of the set. A gap is allowed.
  - Create activities uses `activity-commands.ts` per run, inside one undo entry, and undo removes what it made.
- **Copying a whole document** is **Copy all** in the document's ⋯ menu: plain text plus the `bios-slice` type. Built in M4, not M1.
- **Dragging a selection across blocks** is out. This is A's known limit.

### 4.7 The bar, `/` and `@`

- **The bar** is a React Native view, the web's phone bar plus Undo and Redo, scrolling sideways (decisions 8 and 16):
  - Undo, Redo
  - Insert, Turn into, Checklist
  - Bold, Italic, Link, Create activity
  - Outdent, Indent, Block actions (⋯: Move up, Move down, Duplicate, Delete)
  - Hide keyboard
- **Each button** calls `commitComposition()`, then runs the core command with the selection built from the focused row.
- **`/`** works as on the web (`editor-ui.ts`): at the start of a block or after a space, filtering as you type. Insert lists the web's catalog minus Diagram and Drawing, which are view-only here (decisions 9 and 10).
- **`@`** uses the web's trigger logic on committed text. The popover sits above the keyboard, anchored to `caretRect`. It lists documents and activities from the local `searchMentions` use case, and inserts a `mention` or `activity` atom, as the web does.

### 4.8 Embeds

| Node | On the phone |
| --- | --- |
| `activity` (inline) | Attachment chip: status circle, key, title, drawn from `atoms`. iOS uses `NSTextAttachmentViewProvider`. On Android a `ReplacementSpan` draws it and the view hit-tests touches itself, since spans get no touch events. Circle opens the status sheet; title opens the activity |
| `mention` (inline) | Attachment chip in the accent colour; tap opens the target |
| `drawing` | `@knight-os/drawing`'s `renderShapes` primitives drawn with `react-native-svg`, from the `drawings` map or the node's `snapshot`. Tap: full screen with pinch-zoom. View only (decision 9) |
| `mermaid` | The cached SVG in `diagramPreviews` (light and dark), drawn with `SvgXml`. The web writes it "so clients that can't run Mermaid (mobile, exports) can still show the diagram" (`diagram-previews.ts`). With no current preview, the source shows read-only. View only (decision 10). Typing ```` ```mermaid ```` makes nothing on the phone |
| `collapsible` | Disclosure on the row; toggling writes the `open` attr through a transaction |
| `horizontal_rule` | A hairline row |
| `code_block` | A monospace `BlockTextView` on the muted background. The web has no way to create one, so the phone doesn't either; existing ones edit as text |

### 4.9 Tests that come with the editor

- **Property test (Node, CI).** It drives random sequences of native events through the session:
  - edits with lagging `baseRevision` and repeated `editSeq` gaps;
  - composing edits;
  - boundary keys and bar commands;
  - remote Yjs updates interleaved, including structural ones;
  - text with repeated characters around the caret.

  The oracle is two-replica convergence, plus "screen runs equal model runs for every block" after each step.
- **Two-replica convergence (Node).** The web's real view and the mobile session edit the same doc concurrently. After exchanging updates, both produce equal ProseMirror JSON and equal state vectors. Run over the fixture of every block and mark.
- **Conflict outcomes, asserted, not just converged.** Each case has a written expected result, matching what two web browsers do today:

  | Case | Expected result |
  | --- | --- |
  | Type into a line while the other side turns it into a heading | The typed text is lost; council probe; same on the web |
  | Type into a line while the other side splits it | Text typed after the split point lands at the end of the first half (the binding's behaviour; same on the web) |
  | Type into a line while the other side deletes it | The typed text is lost |
  | Two sides join the same pair of lines | One join |
  | Wrap in a list against a delete | The delete wins |
- **Fixture parity.** Every node and mark round-trips through web parse → Yjs → mobile session → Yjs → web serialize unchanged.
- **Version gate.** An app on schema N opens a document written at N+1, and separately has a document open when an N+1 update arrives as a real `content.diff` from a client that already has entries in the document. In both cases the bytes don't change, nothing is saved, the session is read-only, and no derived field is written. The first edit of a session can still be undone after its version key is written.
- **On device:** M1 (§9).

## 5. Timers and routines outside the app

Timer state is already stored as timestamps (`time_entries` + `routine_runs`), and the clock is a pure function of those rows and the current time. Mobile adds one pure function, the **cue planner**:

```
planCues(routine, run, entries, now) → [{ at, cue: work|rest|finish, stepId, title, nextTitle }]
```

It builds on `routine-view.ts`'s `ScheduledCue` and lives in `packages/data` (§11). Whenever the timer changes, the app cancels every bios alert and schedules the next 16 cues. iOS keeps at most 64 pending notifications per app ([ios-64]). The timer changes when:
- this phone starts, pauses, skips or finishes it;
- after any pull that changed `time_entries` or `routine_runs`;
- after the workspace-wide timer reconcile (M-SL5).

### Delivery in two steps (both in v1)

**M5a: alerts and the in-app bar.**
- A local notification fires at each cue ([notifications]). Its title is the step, e.g. "Chord changes · 5:00".
- **Sounds:** bell, beep and chime, bundled as `.wav` files rendered from the web's tones in `timer-runner.ts`.
  - On Android each sound needs its own channel, because Android 8+ ties a sound to a channel.
- **iOS:** the alerts use `interruptionLevel: 'timeSensitive'`.
  - This needs the `com.apple.developer.usernotifications.time-sensitive` entitlement and the matching capability in the Apple Developer Portal ([notifications]).
  - Users can turn Time Sensitive off, so delivery is never guaranteed.
- **Android:** delivery is best effort. Doze can delay cues that are close together, even when exact alarms are allowed ([doze]). M5a tests a short work/rest sequence in Doze.
- **Action buttons** (Pause / Skip / Done) use `opensAppToForeground: true` on both platforms in v1.
  - No JS path is documented for an iOS action tapped while the app is killed.
  - On Android, background handling of a killed app's actions is reported to drop or delay taps ([expo-36282]).
  - Handling actions in the background is a later step.

**M5b: the clock outside the app.**
- **iOS Live Activity** through `expo-widgets` ([widgets]):
  - it shows the routine, the step clock, the remaining routine time, and the next step;
  - both clocks use SwiftUI `Text(timerInterval:)` ([ui-text]), which ticks while the app is suspended or killed;
  - at most 8 hours active, plus 4 on the Lock Screen ([activitykit]);
  - no buttons in v1. Buttons need App Intents, and support in `expo-widgets` is unverified;
  - `expo-live-activity` is archived ([sml-live-activity]).
- **Android ongoing notification:** see TN below.

### TI. iOS: a step ends while the app isn't running

The OS doesn't wake the app on time. When Scales ends, the step clock stops at 0:00 and doesn't show "Chord changes" until the app runs. The cue alert does fire on time.

- **TI-1. Accept it (recommended).** The routine clock stays correct, and tapping the alert or opening the app updates the Live Activity.
- **TI-2. Server push.** The server sends an ActivityKit push at each cue. This needs APNs and a server job queue, and only works online.
- **TI-3. AlarmKit (iOS 26+).** Each step is a system countdown that breaks through silent mode ([alarmkit]). There is no official Expo module.

### TN. Android: the ongoing notification

Swiping the notification away (allowed on Android 14+, [android14]) doesn't stop the timer: its state is in the database, and the cue alerts still fire.

Android has the same gap as iOS (TI):
- When a step ends while the app isn't running, no app code runs.
- With TN-1, the ongoing notification keeps reading "Scales · ends 9:47" until the app opens. Only the cue alert shows the new step.
- Accepted for v1, as TI-1 is.

- **TN-1. `expo-notifications` only (recommended).** A sticky notification that reads "Scales · ends 9:47". It is updated on every timer change, with no new dependency.
- **TN-2. `react-native-notify-kit`** ([notify-kit]): a system-drawn chronometer.
  - It is a fork of Notifee, which was archived in 2026-04 ([notifee]).
  - The fork has one maintainer, and its chronometer and trigger behaviour are unverified.
  - It is worth adding only if a spike passes.
- **TN-3. A custom Expo module:** chronometer, and later Android 16 Live Updates ([live-updates]).

### TA. Android exact timing

Android 14+ denies `SCHEDULE_EXACT_ALARM` by default ([exact-alarm]).

- **TA-1. Ask for `SCHEDULE_EXACT_ALARM` the first time a countdown starts (recommended).** If the user declines, timing is approximate.
- **TA-2. `USE_EXACT_ALARM`.** Granted at install, but Play allows it only for alarm or timer apps ([play-exact]).
- **TA-3. Inexact only.**

### TD. Which devices ring for a timer

- **TD-3. A per-device setting, Settings → Timer alerts On/Off (recommended, mocked).**
  - No schema change.
  - A phone set to Off still shows the clock.
  - A routine started at the desk still rings on the phone you carry.
- TD-1. Every device always rings.
- TD-2. Only the device that last started or resumed the timer. Needs an `alertDeviceId` column. It can't cancel cues already scheduled on a suspended phone.

### Full screen

The full-screen timer keeps the screen awake with `expo-keep-awake` ([keep-awake]).

---

## 6. Sync UX and scheduling

Mobile follows desktop §4: the same engine facts, the same lock, the same backoff and the same status shape (SL11). Where the phone differs, it's because of the app lifecycle:

| Trigger | Action |
| --- | --- |
| Workspace opens, app returns to the foreground (30 s or more since the last sync), network comes back, **Sync now** | push, then pull |
| Every 60 s while in the foreground | push, then pull |
| A local write | push 2 s after the last write, at most 10 s after the first |
| Timer start / pause / skip / done | push immediately |
| App goes to the background | push, best effort |
| Pull to refresh on a list | push, then pull |

- **Editor saves don't wait for the lock to be durable:** they go to the document's journal first (§4.3).
- **One lock per database** covers use-case writes, push, pull and reconcile. A tap on Pause waits for at most one in-flight pull. M1 measures that wait on a slow network.
  - The React Native binding's `transaction()` releases its lock between statements ([turso-rn-src]), so this lock is required.
- **Backoff:** 5 s → 30 s → 2 min → 5 min. The state shows "Sync failed" after three failures in a row. Tapping it offers **Retry**, the same word desktop uses.
- **When `pull()` returns true** ([turso-usage]):
  1. reconcile derived fields (SL6);
  2. reconcile activity numbers (SL7);
  3. reconcile open timer entries workspace-wide (M-SL5);
  4. invalidate `dataKey(workspace)` (no live queries, turso#8850);
  5. open editor sessions apply the new rows (§4.3);
  6. re-plan cues.
- **No long poll** (turso#11236). **No device DDL** (SL9): the app checks `schema_version` on open.

### SB. Background sync

- **SB-2. None in v1 (recommended).** iOS stops background tasks after the user force-quits the app, and runs them on its own schedule otherwise ([bg-task]).
- SB-1. `expo-background-task`, opportunistic. The minimum interval is 15 minutes, and the OS decides when it runs.

### Indicators (quiet)

| State | What shows |
| --- | --- |
| Synced, or syncing | Nothing |
| Offline | **Offline** in the bar of the tab roots |
| Offline with local changes | **Offline** in the bar; Settings → Sync reads "Not synced since 14:02" |
| Sync failed (three in a row) | **Sync failed** in the bar; tap it for **Retry**. Settings shows the error |
| Session rejected | **Signed out** in the bar; tap it for the sign-in sheet. Data stays usable (§7) |
| Conflicts | Nothing. Fields: the last push wins, per column for updates (§10). Documents merge |

There is no change count: `cdcOperations` counts low-level operations, as desktop found. Times are clock times, not "2 min ago".

**A deliberate difference from desktop.**
- Desktop puts "Offline · not synced since 14:02" in its status row.
- A phone's navigation bar has no room for that, so mobile shows only **Offline** in the bar, and "Not synced since 14:02" in Settings.
- The words and states are the same (SL11).

**Theme.** Theme is a user preference that syncs through the server, as desktop SL8 has it, so it sits under Account in Settings. Timer alerts is the only setting for this phone alone.

**SI. The offline word.**
- **SI-1. A word in the bar (recommended).**
- SI-2. Settings only.
- SI-3. A dot, which is an unlabelled icon.

---

## 7. Auth, online and offline

### Server

- Add the `expo()` plugin from `@better-auth/expo` and the trusted origin `bios://` ([ba-expo]).
- `sync.credentials({ workspace })` is shared with desktop (SL10). It returns a database-scoped token that expires after 1 day ([turso-token]).

### Device

- **Session:** `expoClient({ scheme: 'bios', storage: SecureStore })`. The cookie lives in the Keychain or Keystore, and tRPC calls send it with `authClient.getCookie()` and `credentials: 'omit'` ([ba-expo]).
- **Turso token:** kept in SecureStore with its expiry.
  - The `authToken` function returns it, and refreshes it through `sync.credentials` once half its life has passed.
  - **On a 401 from Turso** (for example after desktop's token rotate on member removal), the app drops the token and fetches a new one at once.
  - The engine calls `authToken` before every sync request. That comes from the source; the docs show only a string (M1 checks).
- **Files** live at `users/<userId>/ws-<workspaceId>.db`, as on desktop, so a second account never sees the first account's data.

### The guard

`Stack.Protected` lets the app in when **this user has a local workspace**, not when the session is valid.

better-auth's cached session hydrates only while `expiresAt` is in the future ([ba-expo-src]). A session-based guard would therefore send a phone that has been offline for a long time to a sign-in screen it can't get past.

### Flows

1. **First launch** needs the network:
   - Sign in → Workspaces (skipped when there is only one) → first download → Today.
   - If the download fails: **Retry** and **Back to workspaces** (ui.html §11).
2. **Later launches**, online or offline: open the last workspace at once. Sync starts when it can.
3. **Session rejected (401 from the server)** — local data never locks (desktop D6):
   - The bar shows **Signed out**, and tapping it opens the sign-in sheet.
   - Edits keep saving locally and are pushed after sign-in.
   - Another user signing in gets their own `users/<id>` folder.
4. **Removed from a workspace (403):**
   - That workspace shows **No access** in Workspaces.
   - Its file is deleted when the user opens it and confirms **Remove from this phone**.
5. **Switch workspace:**
   - Settings → Workspace → Workspaces.
   - The previous database gets a final push and is closed.

**AS. Sign-out** (desktop decision D6c, decided once for both apps):
- **AS-0. Ask each time (recommended, matches desktop D6c).** Sign out opens a sheet with **Keep data on this phone** and **Remove data from this phone**. Remove warns first if local changes are waiting.
- AS-1. Always keep, and stop syncing. Signing in again as the same user is instant.
- AS-2. Always remove.

**AE. Encryption at rest.** The React Native sync binding has no local encryption option ([turso-rn-src]).
- **AE-1. Rely on iOS Data Protection and Android file-based encryption (recommended).**
- AE-2. Wait for the binding to add it.

Admin stays web only.

---

## 8. Code sharing

| Layer | Where | Used by |
| --- | --- | --- |
| Schema, repositories, use cases, `domain/`, `dataRouter`, `content/` helpers | `packages/data` (SL1, SL3) | server, mobile, later desktop |
| ProseMirror schema, commands, keymap chains, input rules, block ids, binding to Yjs, derivation | `packages/editor-core`, no DOM (§4.2, M-SL6) | web, mobile, server derivation, later desktop |
| Cue planner `planCues` | `packages/data/domain` (M-SL2) | mobile; later desktop tray |
| Data client: `@trpc/tanstack-react-query` over `dataRouter`, same procedure names and inferred types | in-process `localLink` on the phone ([localLink]); HTTP on the web | all |
| Jotai atoms with no DOM imports (list view state, collapsed groups, new-activity draft) | shared module | mobile, later desktop |
| Editor view: DOM parse and serialize, node views, popups | `apps/web/src/editor` | web |
| Editor view: block views, session, bar | `apps/mobile/src/editor` (§4) | mobile |
| `packages/drawing` | as is; its `renderShapes` primitives are drawn with `react-native-svg` on the phone | all |
| `@knight-os/auth/client` | as is, plus `expoClient` on mobile | all |
| UI components | **not shared** (Tailwind + Base UI on the web; Uniwind + React Native Reusables on mobile) | — |
| Navigation, sheets, notifications, Live Activity, Turso executor and lock, sync scheduler, SecureStore | `apps/mobile` only | — |

**The executor (checked in M1).** Mobile injects Drizzle `sqlite-proxy` from the 1.0 RC, which desktop pins (SL2).
- Drizzle *asks* for a row mode on each call: `rowMode: 'array' | 'object'` (in the RC's `driver.d.ts`; [drizzle-proxy]).
- Joins ask for `'array'` and read columns by position. A probe returned undefined fields when given object rows.
- The React Native binding returns rows **only as objects keyed by column name** ([turso-rn-statement]). Two columns with the same name in a join, such as `id`, collapse into one key.

Options:
- **EX-1. Patch the binding to return positional rows (recommended),** with `pnpm patch`, and send the patch upstream. The JSI statement most likely reads columns by index internally; that is unverified.
- EX-2. Lint the repositories so no query selects two columns with the same name. The executor then rebuilds arrays from `Object.values`.
- EX-3. Wait for an upstream raw mode.

M1 checks the chosen option on the real binding with a join that selects two `id` columns, a `RETURNING`, and a Yjs BLOB written and read back.

**Workspace settings.** They stay on the server and are changed online (desktop SL8, D19). The phone keeps a read-only cache, so the Today screen's timezone and daily-note format work offline.

**The sharing rule.** A module is shared only if it imports nothing from React DOM, React Native, Electron or Node.

---

## 9. Risks, build order and tests

### Risks

| # | Risk | Mitigation |
| --- | --- | --- |
| 1 | The native block editor can't match the pass bars: input methods, focus between blocks, open time | M1 decides. Fallbacks in README: D first, then B |
| 2 | `@tursodatabase/sync-react-native` 0.8.4 doesn't build on React Native 0.88 / SDK 58 (turso#12274, open on 2026-12-05) | Start on SDK 57; M1 also tries SDK 58 with the patch (§10 F1) |
| 3 | The binding (`ySyncPlugin`, `_typeChanged`, `updateYFragment`) is private API in y-prosemirror | Pin the exact version on web and mobile; one wrapper (`binding.ts`) with convergence tests; upgrade both together |
| 3a | An app behind the web's schema deletes content it can't read | The schema-version gate (§4.3): newer documents open read-only |
| 4 | Yjs and lib0 on Hermes: crypto, speed | Polyfill + Metro resolver in M1; measure merge, diff and rebuild on a mid-range Android |
| 5 | `transaction()` isn't isolated in the React Native binding | One lock per database, with tests |
| 6 | Live Activity can't change step while the app isn't running | TI-1 |
| 7 | Android exact-alarm policy | TA-1 |
| 8 | Turso data-loss bugs and schema drift (desktop R1, R4) | Pinned versions, server-owned DDL, the two-replica suite |
| 9 | A full-access token lets any member write any synced table | D19: settings stay on the server; members already edit all app data on the web |

### Milestones (each ships with its tests)

**M1. Prototype on real phones: the editor and a sync loop.** A throwaway app; real code in `packages/editor-core`.

**Devices:**
- iPhone 12, or older;
- Pixel 6a, with Gboard;
- Samsung Galaxy A55, with Samsung Keyboard;
- SwiftKey on one of the Androids.

Nothing else starts until every bar passes in release builds. **Every bar ends with the same oracle:** the text and marks each native view shows, read back through a debug command, equal the core's runs for every block, and the expected text is present exactly once.

*Editor pass bars:*
- **Speed.**
  - JS-thread work per committed edit (apply, plugins, binding, React reconcile) has p95 under 8 ms on the Pixel 6a, in a 20,000-word document.
  - Enter to caret blinking in the new block: p95 under 50 ms.
  - A rule-fired restyle (`**bold**`, `- `): p95 under 50 ms.
  - A line wrapping while typing moves the rows below in the same frame.
  - Journal append after a keystroke: p95 under 20 ms.
- **Size.**
  - A 5,000-word document opens in under 500 ms.
  - A 20,000-word document opens in under 1.5 s, scrolls at 55 fps or better (p95), and keeps app memory under 300 MB.
  - A 5,000-word document typed on the phone offline (un-compacted, rows as merged by the save queue) opens in under 800 ms.
- **Type-ahead.** Scripted input at 15 characters a second, across Enter and Backspace-at-start, with the JS thread artificially delayed 100 ms, in English and Japanese on Gboard and on iOS. No character is lost, doubled or put in the wrong block, and the keyboard never drops.
- **Input methods.** 50 sentences each:
  - iOS: Japanese Kana and Romaji, Chinese Pinyin, autocorrect, dictation including "new line", QuickPath;
  - Android: Gboard, Samsung Keyboard and SwiftKey, including glide and voice typing;
  - an Arabic or Hebrew paragraph and one that mixes directions.
- **Mid-composition.**
  - A remote edit lands in the **same** block, before and then after the composing range. The composed text appears once, and the remote edit is kept.
  - The app goes to the background mid-composition and comes back, with nothing lost.
  - Gboard leaves a word composing under an idle caret while a remote edit arrives for that block: the edit shows within about 1 s, and the word stays. Continuing the same word afterwards neither doubles nor replaces it, on Gboard, Samsung Keyboard and SwiftKey.
  - A Japanese candidate list stays open for 3 s while a remote edit arrives: nothing commits early, on iOS and Android.
  - A bar button tapped mid-word applies to the committed word, on each keyboard.
- **Structure.**
  - Enter, Backspace at start (including on an empty block, on each keyboard), Indent, Outdent, Turn into, `- ` and a list lift, done mid-word. Results match the web for the same sequence, and the keyboard and caret are kept.
  - Backspace after a divider and after a chip selects it, and a second Backspace deletes it.
  - The focused block keeps its view, caret and keyboard through Turn into, `- `, Indent, Outdent and Move up/down, and through undo and redo of each.
  - Per Enter on Android, the number of `startInput` calls is recorded, auto-capitalisation is checked on Samsung Keyboard and SwiftKey, and the keyboard layout doesn't change.
- **Every block and mark** in `schema.ts` renders and round-trips:
  - drawing and diagram, with a web-side change to each refreshing the phone;
  - activity and mention chips, including taps on the circle and the title;
  - a bios-to-bios paste;
  - multi-line plain paste.
- **Merging.**
  - The real web editor and the phone each make 200 edits to the same document, offline then synced, 20 times. Phone edits are typed through the native views (XCUITest / UiAutomator), not the session API. Both end with equal ProseMirror JSON and state vectors.
  - The same again with both online, editing at once.
  - The §4.9 conflict cases give their written results.
- **Undo.**
  - Undo and redo, then kill and reopen: the undone state is what reopens, on both peers.
  - Undoing Create activities removes the activities.
- **Durability.**
  - Kill the app 300 ms after typing, three times: while idle, during a pull throttled to 3 s, and during a stalled pull. Nothing that was on screen is lost.
  - The same after a failed database write.
  - Kill the app after typing, relaunch it to a different screen, and the edit still reaches the web peer (journal drained at workspace open).
- **Version gate.** An app one schema version behind opens a newer document read-only, and its bytes don't change. The same when the newer update arrives by pull while the document is open, fed as a real diff, including while typing: what was on screen before stays saved, and the view stops taking input.
- **Text input comparison.** Half a day reproducing RN #58807 and #54163 on the target SDK with React Native's `TextInput`, to confirm the choice of our own view.

*Sync-loop pass bars:*
- One workspace database syncs between the phone and the **real web editor**, backed by the proposed transport, through Turso Cloud.
- Offline field edits on both sides resolve as documented: last push wins per column.
- Document edits on either side reach the other, including:
  - a retried push replaying without duplicates;
  - an update that only deletes;
  - a fresh peer opening a document after server compaction.
- Also checked:
  - an async `authToken`;
  - the proxy executor with positional rows (EX), a join selecting two `id` columns, `RETURNING`, and a BLOB round trip, all through the lock;
  - whether `pull()` holds local writes during network I/O, which decides whether the journal (§4.3) is load-bearing or only a safety net;
  - how long a Pause waits during a slow pull.

*Decision 15 (2 days, optional):* `@apollohg/react-native-rich-text-editor` against our fixture.
- Does it read our documents?
- Do its snapshots decode as plain Yjs v13 updates?
- Can it run with our own update channel instead of its WebSocket ([apollohg-collab])?

Results are written into this file.

**M2. Shell, auth and sync.**
- **Scope:** `apps/mobile`, Uniwind, React Native Reusables, tabs, sign-in, Workspaces, first download, the sync scheduler, Settings. Also shared routes under native tabs, and a picker sheet over a form sheet.
- **Tests:**
  - *Unit (vitest):* the scheduler's triggers, debounce, backoff and lock order.
  - *Integration:* the proxy executor and the lock against the Node binding of the same engine.
  - *End-to-end (Maestro on EAS Workflows, [eas-maestro]):* sign in → workspace → Today. Then airplane mode and a cold relaunch with an empty query cache: Today opens, and an activity can be edited and reopened.

**M3. Activities, areas and goals.**
- **Scope:** lists, detail, create, rename, pickers, sub-activities, field values.
- **Tests:**
  - *Integration:* the shared `dataRouter` suites.
  - *End-to-end:* create an activity and set its status offline, then go online and check it synced.
  - *Integration, two replicas (if decision 17 is TR-1):* two devices start different timers offline; after a pull, one timer runs on both (M-SL5).

**M4. Documents and Today.**
- **Scope:** Notebook, Today, the Documents tabs, the editor from M1 made production-ready, mentions, attach and detach, Select mode and Create activities, bios-to-bios paste.
- **Tests:**
  - *Integration:* two replicas edit the same document offline and converge.
  - *Integration:* two phones create today's daily note offline and converge on one note with one title (SL4's merge). Renaming today's note on one phone makes both phones create a new one.
  - *Integration:* two phones create a document in the same area offline and end with one owned folder.
  - *End-to-end:* kill after an edit; it survives the reopen. A failed database write followed by more typing and a kill leaves every committed edit in order.

**M5a. Timers in the app.**
- **Scope:** full-screen timer, the running bar, cue notifications, sounds, the Timer alerts setting.
- **Tests:**
  - *Unit:* `planCues` with a guitar routine, a 50/10 focus block × 2 and a release checklist with stopwatches. Re-planning after a remote pause.

**M5b. Live Activity and the Android ongoing notification.**
- **Tests:** a manual device checklist, because Maestro can't inspect the Lock Screen.

**Later:** drawing and diagram editing, widgets, Live Activity buttons, AlarmKit, an Android chronometer or Live Updates, background sync, media attachments, a tablet layout.

---

## 10. Flagged settled decisions

1. **F1. Turso React Native vs Expo SDK 58.**
   - 0.8.4 and 0.9.0-pre.6 fail to build on React Native 0.88: `RCTCxxBridge` was removed, and install fails in bridgeless mode (turso#12274, open, with a patch in the thread).
   - Expo SDK 58 ships React Native 0.88. SDK 57 ships 0.86.3, and the package is untested there.
   - **F1-a. Start on SDK 57 if M1 builds (recommended).** SDK 58 makes the scene lifecycle mandatory, so the later move is a known migration. M1 also tries F1-b. If the patch is small and works, starting on SDK 58 avoids that migration.
   - F1-b. Use SDK 58 with the patch through `pnpm patch`.
   - F1-c. Wait for a Turso fix.
2. **F2. "Per column" is confirmed only from the source,** and only for updates. Inserts with the same primary key overwrite the whole row (desktop F2) ([turso-conflicts]).
3. **F3. Drizzle.** The React Native host must use `sqlite-proxy` from the same 1.0 RC that desktop pins. The proxy migrator reads files with `node:fs`, but under SL9 devices never migrate, so this doesn't matter.
4. **F4. No local encryption** in the React Native binding (AE).

---

## 11. The shared layer (owned here now)

Desktop is parked, so this design owns what web, mobile and a later desktop share. Desktop's SL1–SL12 and D19–D23 (`docs/design/desktop/DESIGN.md` §11–§12) are the input. Each is listed below, adopted or changed.

| Item | What it is | Here |
| --- | --- | --- |
| SL1 | Shape of `packages/data`: schema, repositories, use cases, domain, `dataRouter`, content, reconcile | **Adopted**, plus `packages/editor-core` beside it (M-SL6) |
| SL2 | Drizzle 1.0 RC, pinned | **Adopted**; the phone uses `sqlite-proxy` with positional rows (EX-1, §8) |
| SL3 | One transport-free `dataRouter`; the phone calls it in-process through `localLink` | **Adopted.** Content procedures take and return base64 at every boundary (HTTP, IPC, `localLink`): one payload type everywhere |
| SL4 | Rules for synced tables: text UUIDs, deterministic keys for singletons, no unique constraints but the key, no foreign keys, fractional sort keys, ISO timestamps | **Adopted as written,** including daily notes: random ids, found by place and title, duplicates merged after a pull. A renamed or moved note stops being today's (Knight, 2026-12-05) |
| SL5 | `content_updates`: immutable Yjs v2 rows, client batch ids, `ON CONFLICT DO NOTHING` | **Adopted.** The phone appends in-process from the editor session (§4.3) |
| SL6 | Title, excerpt and mentions derived where content is written, tracked by `derived_from` | **Adopted**; derivation uses the editor core (M-SL6) |
| SL7 | Activity numbers: max + 1, renumber duplicates after a pull | **Adopted** |
| SL8 | Workspace settings stay on the server, cached read-only | **Adopted** |
| SL9 | The server owns the schema; devices never run DDL; `schema_version` checked on open | **Adopted** |
| SL10 | `sync.credentials`: database-scoped token, 1-day life, rotate on member removal | **Adopted**; refresh at half-life, re-fetch on a Turso 401 |
| SL11 | Sync status shape: synced, offline, signed-out, failed; no count | **Adopted**; words only on the phone |
| SL12 | Database naming `ws-<workspaceId>`, one group on AWS | **Adopted** |
| D19 | Members' devices get full-access tokens; workspace settings stay server-side | **Adopted** |
| D20 | Field values as one row per value | **Adopted** |
| D21 | Deletion markers in their own table; no purge in v1 | **Adopted** |
| D22 | Only the server compacts content rows | **Adopted** |
| D23 | Derivation as pure functions over `Y.XmlFragment`, matched to the editor by a test | **Changed to D23(b)** (M-SL6) |

**Changes and additions:**

- **M-SL6. `packages/editor-core` (changes D23).**
  - Option A needs the schema, commands and input rules without a DOM anyway (§4.2).
  - Derivation (`titleOf`, `contentOf`, mentions) can then run on the core's schema on every host. The alternative is re-implementing it over raw `Y.XmlFragment` and testing that the two agree.
  - **Recommended:** derive through the core. One implementation, already tested by the web.
  - **Version rule.** A host whose `SCHEMA_VERSION` is behind a document's never derives that document's fields (§4.3, step 1), because the core would drop the nodes it can't read.
  - **Alternative:** D23(a) as desktop proposed.


- **M-SL1 (withdrawn in revision 10).** It proposed `daily:<isoDate>` keys and a date-only title (DN-1). Knight chose SL4's rule for the web port: the title stays editable, and a renamed or moved note stops being today's note. Mobile follows SL4 as written, so the editor has no daily-note special case.
- **M-SL2. `planCues()`** in `packages/data/domain`, shared by mobile alerts and, later, the desktop tray.
- **M-SL5. Which timer survives after a pull (replaces desktop §4, reconciler 3).**
  - Today, one timer runs at a time in a workspace: starting one pauses the other (`apps/web/src/local-db/time-entries.ts`).
  - Desktop's reconciler is per activity: the earliest entry wins, and the others become zero-length entries. That doesn't cover two devices that start *different* activities offline, which leaves two timers running.
  - **TR-1 (recommended): workspace-wide, and independent of pull order.**
    - **User actions are the source of truth.** Explicit start, resume, pause, skip and done are kept as recorded. Everything the timer derives from them is *output*:
      - entry ends;
      - handover entries;
      - ticks on generated steps;
      - the routine's cursor.
      This needs an additive `started_by: 'user' | 'handover'` on `time_entries`, and output rows marked `by: 'reconcile'`.
    - **Ordering.** Explicit starts across the workspace are ordered by `(started_at, id)`, so simultaneous starts still give one winner.
    - **Cutoffs, per entry.** Every user start gets a cutoff: the next explicit start of *another* top activity after it. This applies whether the run is still open or was later paused.
      - During replay, the run ends at whichever comes first: its own recorded pause, stop or done, or the cutoff.
      - The recorded user action itself is kept as it is. If A starts at 0:00, B starts on another device at 0:05, and A is paused at 0:20, replay ends A's run at 0:05. A step that would have finished at 0:10 isn't ticked.
      - Cutoffs are a pure function of the set of user actions, so every replica computes the same ones once it has the same rows.
    - **Replay, not patching.**
      - After a pull, each affected routine's output is recomputed by replaying its user actions plus its cutoffs through the existing pure routine engine (`routine.ts`). The previous reconcile output is then replaced.
      - Example: a cutoff that arrives late, at 0:05 for a step that started at 0:00, undoes a step a replica had marked done because it saw only a cutoff at 0:20, and moves the cursor back.
    - **Output rules.**
      - Entries that start after a cutoff become zero-length entries at their own start.
      - Handover ids are deterministic: `handover:<prevEntryId>:<activityId>`.
      - The reconciler never calls `now()` and never touches `updated_at` (SL4).
    - **Duplicates on one activity** keep desktop's rule: the earliest wins.
    - **Cost.** This is the largest single piece of shared logic in the design. It reuses the routine engine, but it needs the user-action / output split above. That cost is the main reason to consider TR-2.
  - TR-2: keep desktop's per-activity rule only, and accept two running timers after this case.
  - **This is README decision 17,** because of its cost. M1 doesn't need it; it is built in M3 if chosen.
  - **Tests.** Three replicas pull in different orders. They must end with identical durations, cursors, ticks and entry ids. The cases:
    - a handover in flight;
    - a late, earlier cutoff that undoes a step already marked done;
    - two starts with the same `started_at`;
    - an activity resumed after its entry was closed by reconcile: the old entry stays closed at its own cutoff.
    - a run paused explicitly *after* another device's start: it is cut at that start, and the derived tick it would have earned is not kept.

    The tray, the running bar and the cues all follow the winner. The rule applies to every host that runs timers.

Dropped since revision 2:
- **M-SL3 (token scope).** Covered by desktop D19(a): settings stay on the server, and every member gets full access to synced data, as on the web today.
- **M-SL4 (append ids).** SL5 already has client batch ids with `ON CONFLICT DO NOTHING`.

---

## 12. Builder decisions

These are the README's B-list, with the detailed option names used in this file.

| README | Here | Default |
| --- | --- | --- |
| B1 | §10 F1 | **F1-a** SDK 57; M1 tries F1-b |
| B2 | §2 NR | **NR1** shared routes across tabs |
| B3 | §3 U-1, U-2 | **Uniwind free + React Native Reusables** |
| B4 | §3 U-3, U-4 | **`@expo/ui` for the date picker and the Live Activity; TrueSheet + `formSheet`** |
| B5 | §4.2, M-SL6 | **`packages/editor-core`, headless, shared** |
| B6 | §4.4–§4.5 | **Our own `BlockTextView` per platform, a hand-written Fabric component with a C++ shadow node**; `TextInput` only reproduced in M1 |
| B7 | §6, §8 | **Turso Sync 0.8.4, `sqlite-proxy`, `packages/data`** (settled), with **EX-1** positional rows |
| B8 | §6 | **The trigger table; SB-2** no background sync |
| B9 | §7 | **`@better-auth/expo`, email and password in the app** |
| B10 | §7 | **The guard is "a local workspace exists"** |
| B11 | §5 | **TI-1, TA-1, TD-3** |
| B12 | §5 | **`expo-widgets` Live Activity; TN-1** `expo-notifications` ongoing notification |
| B13 | §7 | **AE-1** OS encryption |
| B14 | §9 | **As listed per milestone** |
| B15 | §11 | **Adopt SL1–SL12 and D19–D23 with M-SL6.** Daily notes follow SL4 as written. M-SL5 (TR-1 or TR-2) is README decision 17 |

---

## Sources

[native-tabs]: https://docs.expo.dev/router/advanced/native-tabs/
[custom-tabs]: https://docs.expo.dev/router/advanced/custom-tabs/
[glass-effect]: https://docs.expo.dev/versions/latest/sdk/glass-effect/
[router-v55]: https://expo.dev/blog/expo-router-v55-more-native-navigation-more-powerful-web
[shared-routes]: https://docs.expo.dev/router/advanced/shared-routes/
[modals]: https://docs.expo.dev/router/advanced/modals/
[base-ui]: https://base-ui.com/react/overview
[jotai-rn]: https://github.com/pmndrs/jotai/blob/main/docs/guides/react-native.mdx
[tq-rn]: https://tanstack.com/query/latest/docs/framework/react/react-native
[compiler]: https://docs.expo.dev/guides/react-compiler/
[lucide-rn]: https://lucide.dev/guide/packages/lucide-react-native
[sdk58]: https://expo.dev/changelog/sdk-58
[new-arch]: https://docs.expo.dev/guides/new-architecture/
[uniwind]: https://docs.uniwind.dev/
[uniwind-theme]: https://docs.uniwind.dev/theming/basics
[uniwind-pricing]: https://uniwind.dev/pricing
[nativewind-v5]: https://www.nativewind.dev/v5
[rnr]: https://github.com/founded-labs/react-native-reusables
[rn-primitives]: https://rnprimitives.com/
[heroui]: https://heroui.com/docs/native/getting-started/quick-start
[gluestack]: https://gluestack.io/ui/docs/home/overview/introduction
[tamagui]: https://tamagui.dev/
[expo-ui]: https://docs.expo.dev/versions/latest/sdk/ui/
[truesheet]: https://github.com/lodev09/react-native-true-sheet
[gorhom]: https://gorhom.dev/react-native-bottom-sheet/
[dom]: https://docs.expo.dev/guides/dom-components/
[10tap]: https://github.com/10play/10tap-editor
[enriched]: https://github.com/software-mansion/react-native-enriched-html
[expo-richtext]: https://docs.expo.dev/guides/editing-richtext/
[lib0-rn]: https://unpkg.com/lib0@0.2.120/package.json
[yjs-hermes]: https://discuss.yjs.dev/t/has-anyone-installed-yjs-for-react-native/2137
[svg]: https://github.com/software-mansion/react-native-svg
[skia]: https://github.com/wcandillon/react-native-skia
[ios-64]: https://developer.apple.com/forums/thread/811171
[notifications]: https://docs.expo.dev/versions/latest/sdk/notifications/
[widgets]: https://docs.expo.dev/versions/latest/sdk/widgets/
[ui-text]: https://docs.expo.dev/versions/latest/sdk/ui/swift-ui/text/
[activitykit]: https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities
[sml-live-activity]: https://github.com/software-mansion-labs/expo-live-activity
[alarmkit]: https://developer.apple.com/documentation/alarmkit
[notifee]: https://github.com/invertase/notifee
[notify-kit]: https://github.com/marcocrupi/react-native-notify-kit
[exact-alarm]: https://developer.android.com/about/versions/14/changes/schedule-exact-alarms
[play-exact]: https://support.google.com/googleplay/android-developer/answer/13161072
[android14]: https://developer.android.com/about/versions/14/behavior-changes-all
[live-updates]: https://developer.android.com/develop/ui/views/notifications/live-update
[keep-awake]: https://docs.expo.dev/versions/latest/sdk/keep-awake/
[turso-rn-src]: https://www.npmjs.com/package/@tursodatabase/sync-react-native
[turso-usage]: https://docs.turso.tech/sync/usage
[turso-conflicts]: https://docs.turso.tech/sync/conflict-resolution
[bg-task]: https://docs.expo.dev/versions/latest/sdk/background-task/
[ba-expo]: https://www.better-auth.com/docs/integrations/expo
[ba-expo-src]: https://github.com/better-auth/better-auth/blob/main/packages/expo/src/client.ts
[turso-token]: https://docs.turso.tech/api-reference/databases/create-token
[localLink]: https://trpc.io/docs/client/links/localLink
[drizzle-proxy]: https://orm.drizzle.team/docs/sqlite/connect-drizzle-proxy
[eas-maestro]: https://docs.expo.dev/eas/workflows/examples/e2e-tests/
[sdk57-support]: https://docs.expo.dev/versions/v57.0.0/#support-for-android-and-ios-versions
[tq-network]: https://tanstack.com/query/latest/docs/framework/react/guides/network-mode
[doze]: https://developer.android.com/training/monitoring-device-state/doze-standby
[expo-36282]: https://github.com/expo/expo/issues/36282
[turso-rn-statement]: https://github.com/tursodatabase/turso/blob/main/bindings/react-native/src/Statement.ts

Turso issues: [#12274](https://github.com/tursodatabase/turso/issues/12274), [#9799](https://github.com/tursodatabase/turso/issues/9799), [#8850](https://github.com/tursodatabase/turso/issues/8850), [#11236](https://github.com/tursodatabase/turso/issues/11236).

Editor research (2026-12-05):

[pm-ref]: https://prosemirror.net/docs/ref/#model
[pm-commands]: https://github.com/ProseMirror/prosemirror-commands
[pm-inputrules]: https://github.com/ProseMirror/prosemirror-inputrules
[y-pm-lib]: https://github.com/yjs/y-prosemirror/blob/master/src/lib.js
[y-pm-sync]: https://github.com/yjs/y-prosemirror/blob/v1.3.7/src/plugins/sync-plugin.js
[y-versions]: https://www.npmjs.com/package/@y/prosemirror
[lib0-pkg]: https://github.com/dmonad/lib0/blob/main/package.json
[lib0-93]: https://github.com/dmonad/lib0/issues/93
[sdk53]: https://expo.dev/changelog/sdk-53
[#58807]: https://github.com/react/react-native/issues/58807
[#56463]: https://github.com/react/react-native/issues/56463
[#56082]: https://github.com/react/react-native/pull/56082
[#54163]: https://github.com/react/react-native/issues/54163
[rn-textinput]: https://reactnative.dev/docs/textinput
[enriched-core]: https://github.com/software-mansion/react-native-enriched-html/blob/main/docs/docs/fundamentals/core-concepts.md
[enriched-458]: https://github.com/software-mansion/react-native-enriched-html/issues/458
[enriched-limits]: https://github.com/software-mansion/react-native-enriched-html/blob/main/docs/docs/misc/known-limitations.md
[enriched-734]: https://github.com/software-mansion/react-native-enriched-html/issues/734
[rn-blocks]: https://github.com/PatoSala/react-native-blocks
[gb-mobile]: https://github.com/wordpress-mobile/gutenberg-mobile
[apollohg]: https://github.com/apollohg/react-native-rich-text-editor
[apollohg-collab]: https://github.com/apollohg/react-native-rich-text-editor/wiki/Collaboration
[expo-controlled]: https://docs.expo.dev/guides/controlled-components/
