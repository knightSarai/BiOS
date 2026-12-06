import type { McpToolMode } from "./context"

const INTRO = `BiOS is the user's personal OS: areas hold activities (tasks, workouts, timed routines), goals, and a notebook of documents and daily notes.`

const REFERENCES = `- Pass names and keys directly: area "Fitness" or "FIT", activity "FIT-42", type, field and option names, goal and document titles, folder paths like "Projects/Bios", dates like "today" or "2026-12-06", ranges like -P7D. Look up ids only when a tool reports ambiguity.
- Errors are JSON with error, message and often nextStep and candidates: follow nextStep.
- Never guess schema: if a type, field or option doesn't exist, don't create one or pick a near match. Ask the user: create it, use an existing one, or go without.`

const BODIES = `- Bodies are Markdown; keep <bios-drawing>, <bios-activity> and <bios-mention> tags exactly. Prefer patch[] to content, with expectedHead (your last contentHead). Text anchors must match once; for repeated lines read includeBlockIds and use block ops.`

const SAFETY = `- Never pass allowDeletingRichBlocks: true or confirm: true, or call delete_permanently, unless the user asked. trash_item deletes and restores.
- Unknown arguments are rejected. Times are RFC 3339 (Z or +10:00) or local like 2026-12-06T09:30 in the workspace timezone.`

const FULL = `${INTRO}

- Call get_workspace_overview first if you don't know the areas and types; it shows this token's scope. Tools it can't use aren't listed.
${REFERENCES}
- Check list_activities with a query before creating tracked things. Build a routine in one save_activity: children[] for steps, series {repeat, gap} for sets with rest timers, fields, logged[]. Repeat a past one with duplicate_activity (dueDate, childOverrides).
- control_timer drives the live timer, log_time records time done without it, complete_activity with recordTime: true keeps timed work.
${BODIES}
- Charts: a Mermaid block (xychart-beta, pie) in a body. Diagrams and sketches: one save_drawing, layout instead of coordinates, arrows bound by box id.
${SAFETY}`

const COMPACT = `${INTRO}

- Call get_workspace_overview first if you don't know the areas and types; it shows this token's scope.
- Core tools are listed. Reach the rest (areas, goals, schema, timers, notebook, drawings, trash, more activity tools) with bios_describe() for an index, bios_describe({domain} or {tool}) for schemas, then bios_read({tool, args}) to read or bios_write({tool, args}) to change.
${REFERENCES}
- Check list_activities before creating tracked things. Build a routine in one save_activity: children[], series {repeat, gap}, fields, logged[]. Repeat one with duplicate_activity via bios_write.
${BODIES}
- Charts: a Mermaid block in a body. Diagrams: one save_drawing via bios_write, layout instead of coordinates.
${SAFETY}`

export const serverInstructions = (mode: McpToolMode) => (mode === "compact" ? COMPACT : FULL)
