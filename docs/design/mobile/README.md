# bios mobile

Status: **draft for approval**, revision 12, 2026-12-05. Nothing is built.

Desktop is parked. This design therefore also owns the parts that phone, web and desktop share: the data package, the sync rules and the editor core. The desktop thread's shared-layer proposals were the starting point.

**Start with [ui.html](ui.html).** It has every screen, in light and dark, with my pick outlined for each choice. This file says the same in words, then lists how it gets built. The engineering detail is in [engineering.md](engineering.md).

---

## What you get

- **The bios app on iPhone and Android:** Today, Activities, Goals, Areas and Notebook. Today, Activities and Notebook sit as icons in a floating bar; a fourth button opens every place (decision 1).
- **It works with no connection.** Everything is saved on the phone first and synced in the background. The web sees your changes after the next sync, and the web's changes reach the phone the same way.
- **A native editor.** It edits the same documents as the web and has every block the web has. It uses the phone's own keyboard, autocorrect, dictation and text selection. When the same document is edited on the phone and on the web, both edits are kept.
- **Timers that keep you informed.**
  - While you're in the app, a bar above the bottom bar shows the running timer.
  - When the phone is locked, the lock screen shows the countdown.
  - When a step ends, a notification plays the timer's sound.
- **Not in the first version:**
  - type, field and status-name editors;
  - workspace settings;
  - admin;
  - drawing and diagram editing;
  - photos and files, which don't exist in bios yet;
  - widgets.

  These stay on the web, or come later.

## How it differs from the web on a phone

| The web on a phone | The app |
| --- | --- |
| ☰ menu for every place | Your three main places one tap away; the rest in a menu from the bottom bar |
| Name in the top bar and again in the page | Name once, in the page. The top bar shows only the status and key, or the area's colour and name |
| Popovers | Sheets from the bottom; the phone's own date picker |
| Dock under the page while a routine runs | The same dock as a bar above the bottom bar, plus the lock screen and step notifications |
| Online only | Offline first; a word in the top bar only when sync needs you |
| The web editor | A native editor, same documents |

---

## Your decisions

Each one is drawn or described in [ui.html](ui.html), with its options side by side.

| # | Question | Options · my pick in bold |
| --- | --- | --- |
| 1 | Getting around | **Icon bar + menu, like Linear:** Today, Activities and Notebook as icons, ⌃⌄ for every place, New in its own circle, making what belongs to the screen (an activity on Activities, a document on Notebook, a goal on Goals…) · five tabs · a menu like the web · four tabs + More. Costs a bar we draw ourselves instead of the phone's own tab bar ([ui.html §2 D](ui.html)) |
| 2 | Workspace and Settings | **In the menu: the workspace on top, a gear for Settings** · with tabs instead: the workspace square, top left · a Settings button on Today |
| 3 | Today | **Just the daily note** · due-today activities above the note |
| 4 | Activity filters | **Two chips (Open, Group by)** · the web's toolbar |
| 5 | Swiping rows | **No swipe; the status circle does it** · swipe right for Done |
| 6 | Activity description | **In the page, under the properties** · a Description row that opens it |
| 7 | Lock screen | **Step and countdown; tap to open** · with Pause and Next buttons |
| 8 | Bar above the keyboard | **Icons, same as the web's phone bar, scrolling sideways.** This goes against your preference for words; I picked it because you already use this bar on the web phone layout · words with a Style panel |
| 9 | Drawings | **View on the phone, edit on a computer** · edit on the phone too |
| 10 | Diagrams | **View on the phone, edit on a computer** · edit the text on the phone too |
| 11 | Sync status | **A word in the top bar when it matters** · Settings only · a dot |
| 12 | Sign out | **Ask each time whether to keep this phone's copy** · always keep · always remove |
| 13 | Smaller things (font, text size, haptics, tablets; [ui.html §12](ui.html)) | **Defaults as listed** · change any |
| 14 | How it's built (the list below) | **Approve the defaults** · change any |
| 15 | A ready-made native editor turned up in the research (see [If the editor prototype fails](#if-the-editor-prototype-fails)) | **Spend 2 days of the prototype checking it against our documents** · ignore it |
| 16 | Undo in the editor. Android has no undo gesture, and the web's phone bar has no Undo | **Undo and Redo at the start of the bar, on both platforms** (iPhone also keeps shake) · in the bar's ⋯ menu |
| 17 | Two devices each start a different timer while offline | **The later start wins; the earlier timer ends at that moment.** This is the biggest piece of shared logic in the design, built with activities, not in the prototype · both keep running until you stop one |

---

## The editor

You picked a native block editor (option A) for now. Here is what that means when you use it:

- **Typing feels like Notes or Reminders.**
  - Each paragraph, heading and list item is the phone's own text view, so autocorrect, dictation, predictive text, the magnifier and the selection handles behave as they do everywhere else.
  - Japanese, Chinese and other input methods work. This is the part the prototype has to prove (below).
- **Every web block is there:**
  - title, text, headings 1–3, quotes, code;
  - bulleted, numbered and checklist lists, nested;
  - collapsible sections, dividers, line breaks;
  - drawings, diagrams, activities, mentions;
  - bold, italic, strikethrough, inline code and links.
- **The bar above the keyboard** is the web's phone bar with Undo and Redo added (decision 16): Undo, Redo, Insert, Turn into, Checklist, Bold, Italic, Link, Create activity, Outdent, Indent, ⋯ (move, duplicate, delete a block), Hide keyboard. It scrolls sideways, as on the web.
  - Typing `/` opens Insert, and `@` opens mentions of documents and activities, as on the web.
  - The web's typing shortcuts work: `- `, `1. `, `[] `, `# `, `> `, `---` and `**bold**`.
  - Insert has the web's blocks except Drawing and Diagram, which you add on a computer.
- **One thing differs from the web.** You can't drag a text selection across two paragraphs. Inside one paragraph, heading or list item, select, copy and paste work as usual.
  - For several lines, long-press a line, choose **Select**, then tick the lines.
  - That is also how you make activities from lines on the phone.
- **Same documents.** If you edit a document on the phone and on the web at the same time, even offline, both edits are kept after sync.
  - One exception, the same as between two browsers today: if one side turns a line into a heading or list, or deletes it, while the other types into that same line, the typing on that line is lost.
  - A phone that hasn't been updated yet opens documents written by a newer web read-only, so it can never damage them. The top bar says **Read-only**; tap it to update bios.
- **If the phone can't save** (very rare: storage full or failing), the top bar says **Not saved** with Retry, and leaving the document asks first.
- **Copy and paste.** Between bios documents nothing is lost: formatting, chips and drawings come along. From other apps, text pastes as plain lines.
- **Undo** undoes your own edits, not the other device's: the bar's Undo and Redo, plus shake on iPhone. Undoing Create activities removes the activities it made, as on the web.
- **Drawings and diagrams** show in the document; tap one to see it full screen. You edit them on a computer (decisions 9 and 10).

**How we find out it works.** The first thing built is a prototype on real phones (below). If it shows that native blocks can't be made smooth, the fallbacks are at the end of this file.

---

## Timers on the phone

Examples: Guitar practice (Warm-up 5:00 → Scales 10:00 → Song 15:00), Deep work (counts up), Release checklist (steps with no timer).

- **The count is never lost.** A timer is start and stop times saved in the data, so it keeps counting whatever happens to the phone or the app.
- **In the app,** the running bar sits above the bottom bar on every screen except the activity itself: the step, the clock and Pause. Tap it for the full-screen timer.
- **When a step ends,** a notification plays the timer's sound (Bell, Beep or Chime), even when the phone is locked or bios is closed. Settings → **Timer alerts** turns them off on one phone. The phone you carry can ring while the laptop stays quiet.
- **On the lock screen,** iPhone shows the step and its countdown (a Live Activity). Android shows an ongoing notification: "Scales · ends 9:50 · next: Song".
- **Two honest limits:**
  - If the phone has fully closed bios, the step alert still comes on time. The lock screen keeps showing the old step until you open bios or tap the alert. Fixing this needs a push server, so it's left for later.
  - Android asks once for "Alarms & reminders" the first time you start a countdown. Without it, alerts can be a little late.
- **Full screen** keeps the screen on.

## Offline, sync and signing in

- **When it syncs:**
  - when you open bios or come back to it;
  - every minute while it's open;
  - a couple of seconds after you change something;
  - at once when you start or stop a timer;
  - when you pull down on a list.

  It doesn't sync while the app is in the background.
- **What you see.** Nothing, while all is well. The top bar says **Offline**, **Sync failed** (tap for Retry) or **Signed out** (tap to sign in) only when it matters. Settings shows "Last synced 14:02".
- **When two phones change the same thing offline:** for a property such as status or due date, the last one to sync wins. Documents merge (see the exception under The editor). Two timers started offline on two devices follow decision 17.
- **Signing in** needs a connection the first time: sign in, choose a workspace, then a one-time download. After that, bios always opens instantly, even offline, and even if the session expires. Your data never locks you out; sync just waits until you sign in again.
- **Sign out** asks whether to keep this phone's copy (decision 12).

---

## First build: prove the two risky parts

Nothing else gets built until this passes on a real iPhone and a real Android phone.

1. **The editor prototype.** It has every block and mark in the schema, and opens a real document that the web edits too. It passes when:
   - typing, autocorrect, dictation and a Japanese keyboard all work in a 5,000-word document with no lag you can feel;
   - Enter, Backspace at the start of a line, Indent and Outdent, the bar's buttons, `/` and `@` all behave like the web;
   - the same document is edited on the phone and the web at once, both offline, then both online, and both edits survive on both sides, every time;
   - closing the app right after typing loses nothing that was on screen for more than a moment, even in the middle of a slow sync;
   - what each line shows on screen always matches the document underneath.
2. **A minimal sync loop.** One workspace database syncs between the phone and the web (or desktop) peer:
   - offline changes on both sides merge;
   - a document edit made on either side reaches the other.

The details and exact pass bars are in [engineering.md §9](engineering.md#9-risks-build-order-and-tests).

After that, in order:
1. the app shell and sign-in;
2. activities, goals and areas;
3. documents and Today;
4. timers in the app;
5. the lock screen and Android notification.

Each ships with its tests.

---

## How it's built: defaults to approve

One line each. The reasons and sources are in [engineering.md](engineering.md).

| # | Area | Default · alternatives |
| --- | --- | --- |
| B1 | Expo version | **SDK 57 (React Native 0.86).** Turso's React Native package doesn't build on SDK 58 yet (turso#12274, still open on 2026-12-05). The prototype also tries SDK 58 with the patch from that issue · SDK 58 + patch · wait |
| B2 | Navigation | **expo-router custom tabs for decision 1's icon bar (native tabs if you pick five tabs), with shared detail screens so an activity opens inside whichever tab you're in** · detail screens above the tabs |
| B3 | Styling and parts | **Uniwind (Tailwind for React Native) + React Native Reusables**, the closest match to the web's Tailwind + shadcn · NativeWind · HeroUI Native · Tamagui |
| B4 | Sheets and native controls | **TrueSheet and native form sheets; `@expo/ui` for the date picker** · one library for everything |
| B5 | Editor core | **The web editor's schema, commands and typing shortcuts move into a shared `packages/editor-core` with no DOM, and run with Yjs in the phone's JavaScript.** The web keeps its view on top of the same core, so both write identical documents |
| B6 | Editor text | **A thin native text view per line, ours, on each platform (Swift and Kotlin).** Every line is a sibling row, so indenting or turning a line into a list never closes the keyboard. It holds the text while you type and reports each edit to the core. React Native's own text input breaks Japanese and Chinese typing when its text is set from code (RN #58807, open), and Software Mansion's rich input can't be driven by our document model (#458, closed as not planned) · React Native's TextInput (cheaper, typing in those languages broken) |
| B7 | Data on the phone | **Turso Sync, one database per workspace; explicit push and pull; Drizzle over a proxy driver; the shared `packages/data`** (settled) |
| B8 | Sync scheduling | **The triggers above; one lock per database; backoff 5 s → 30 s → 2 min → 5 min; no background sync** · background sync every 15+ minutes, when iOS allows |
| B9 | Sign-in | **The email and password form in the app (better-auth's Expo client); session kept in the Keychain or Keystore** · through the browser |
| B10 | Who may open the app | **Anyone with a workspace on this phone, signed in or not**, so an old session never locks you out |
| B11 | Timer alerts | **Local notifications scheduled ahead; Time Sensitive on iPhone; Android asks for exact alarms once** · server push · iOS 26 AlarmKit |
| B12 | Lock screen | **Live Activity through `expo-widgets`; Android ongoing notification through `expo-notifications`** · a custom native module |
| B13 | Encryption on the phone | **The phone's own disk encryption.** The Turso package has no local encryption · wait for it |
| B14 | Tests | **Unit tests for pure logic; integration tests on real Turso files with two and three replicas; Maestro end-to-end on EAS; a written device checklist for the lock screen** |
| B15 | Shared layer | **Adopt desktop's proposals SL1–SL12 and D19–D23, with the changes in engineering.md §11:** derivation through the shared editor core. Daily notes follow desktop's rule, as you chose for the web: the title stays editable, and a renamed or moved note stops being today's. The timer rule is decision 17 |

---

## If the editor prototype fails

You picked A "for now". The prototype's pass bars decide whether it stays. The fallbacks:

- **D. `@apollohg/react-native-rich-text-editor`**, found during the research.
  - It's a native editor on iOS and Android with one Rust core and ProseMirror-shaped documents.
  - Its Yjs layer is tested against y-prosemirror 1.3.7, the version the web uses.
  - It's young: created 2026-03, version 2.3.0, one vendor.
  - It brings its own sync connection, which may not fit Turso.
  - Decision 15 spends 2 days of the prototype checking whether it reads our documents and accepts our own sync channel. If it does, it could replace the native text views in A, or all of A.
- **B. A fully custom native text engine,** on TextKit 2 (iOS) and Compose (Android), written twice. It's the most seamless option, and it allows selection across paragraphs. Expect several times A's cost.
- **C. The web editor in a WebView, polished.** It's the cheapest, and the browser's own input handling is mature, but you ruled it out as the end state.
