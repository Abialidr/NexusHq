- [ ]

# DevsMind: what agents ran into, and what to fix

Based on every agent feedback entry in `.devsmind/local` for the portfolio-manager project, plus a review written during
a Claude Code session on 2026-12-22.

| Source                                                                  | Entries | With real content | Sessions | Period                  |
| ----------------------------------------------------------------------- | ------- | ----------------- | -------- | ----------------------- |
| `feedback_product.jsonl` (tools_used, dropped_and_why, devsmind_better) | 739     | 682               | 53       | 2026-10-16 → 2026-12-22 |
| `feedback_graph.jsonl` (graph_problem, edge_problem)                    | 299     | 101               | 37       | 2026-10-16 → 2026-12-22 |

"Real content" means the entry was more than a bare "none". Of the 299 graph and edge entries, about two thirds say
"none", so the real problems below come from about 100 specific reports.

The counts in brackets are keyword matches across both files. They show which themes come up most, not exact numbers.

---

## Summary: the 5 changes that matter most

1. **Stop making graph nodes out of object-literal keys.** This is the most-reported problem. It produces fake callers,
   meaningless blast-radius numbers, and up to 184 required descriptions on a single commit.
2. **Index JavaScript inside `<script>` blocks in `.html` files.** This is the biggest reason agents fall back to
   grep/Read: the café engine (`public/cafe/index.html`, about 3,000 lines) is invisible to the graph.
3. **Catch callers the graph misses today.** Components used in JSX, server actions imported by client components,
   and aliased imports all show 0 callers.
4. **Retry the Windows `EPERM` rename of `history_scratchpad.json`.** The file gets written but the edit may not be
   staged, which leaves the agent unsure what was recorded.
5. **Return less from `edit_node`.** Show `prior_history` once per node per session, keep caller lists to real
   callers, and add a compact mode.

---

## 1. Object-literal keys indexed as nodes [~44 reports, in almost every session on worker code]

**What happens:**

- Keys inside `obj({...})` JSON schemas, `next/font` options, `metadata.title`, icon maps (`P.home … P.search`) and
  config maps (`findLimits.maxJobs`) each become a `variable` node.
- These nodes then show up as **callers** of unrelated functions:
  | Function | Callers listed | Real callers |
  | ------------------ | -------------- | ------------------- |
  | `runScout` | 67 | 1 (`runFindJobs`) |
  | `TOOLS_ONLY` | 55 | about 8 |
  | `PROPOSAL_VOICE` | 44 | 2 |
  | `runAgent` | 42 | 2 |
  | `notify` | 33 | 1 (`notifyDraft`) |
  | `notifyDraft` | 115 | 2 to 3 |
- They also show up as **callees**: `draftOne → obj.cover_letter`, `preRankSkip → obj.tier`, and so on.
- Each one needs a 40+ character description before `commit_changes` will accept the commit. Reported totals per
  commit include 184, 148, 57, 45 and 25 descriptions.
- Edits inside an array of objects (the `TOOLS` handlers in `scout-mcp.ts`) get recorded against nested property
  nodes (`schema.text`) instead of the array entry.
- `get_node_code` on an arrow-function const returns the body without the leading `const` or the trailing `;`, so
  the agent has to rebuild the exact source before it can remove it.

**Fix:**

- Don't create nodes for properties of object literals that are call arguments or values of a const. Treat the
  parent const as the node.
- Never count a property key as a call edge.
- If some keys must stay as nodes, don't require descriptions for them, or describe them automatically from the
  parent.
- Treat keys shaped like `'GET /health'` as `api_endpoint` nodes.

## 2. Inline `<script>` in HTML is not indexed [~190 mentions of html/script]

**What happens:** the whole 3D café (`public/cafe/index.html`) lives in one HTML file. Agents in more than 20 sessions
used grep, sed or Read to find functions such as `mkPerson`, `panels`, `addAnimated`, `onWheel`, `renderVals` and
`changeTimeZone`. There's no caller information, no history per function, and no dead-code search there.

**Fix:**

- Parse `<script>` blocks (including `type="module"`) as JS/TS with line offsets.
- Optionally index template event bindings (`onclick="fn()"`) as edges.
- Requested follow-ups from the same sessions: a "declared at line N, used at line M" check (it would have caught two
  near-misses on use-before-declaration of a `const`) and a "find unused symbols" query.

## 3. Callers the graph misses [~17 reports]

**What happens:** these all report 0 callers:

| Symbol                                   | Real caller                                  |
| ---------------------------------------- | -------------------------------------------- |
| `JobRadar`, `ProjectCard`, `MotionLayer` | Used as JSX components                       |
| `saveDraft`, `queueCommand`              | Server actions imported by client components |
| `updateSession`                          | Called from `proxy.ts`                       |
| `publicUrl`                              | `Fields.tsx:187`, `SectionList.tsx:33`       |

On top of that, `JobsPage`'s outgoing edges leave out `createClient` and `requireAdmin` (aliased imports), and
`preRankPrompt` showed 1 caller when it was actually dead code.

**Fix:**

- Count JSX element usage (`<Foo/>`) as a call.
- Resolve `@/` path aliases using `tsconfig` `paths`.
- Track `"use server"` exports imported elsewhere.

## 4. Stale edges until commit, and identity problems [~15 reports]

**Edges are stale until commit:** right after an edit, `calls_out` still lists a function whose last call the edit
removed, and new calls are missing. Examples: `getScene3DContent`, `searchPrompt`, `FallbackPicker`.

- **Fix:** re-parse the edited node before building the `edit_node` response.

**Path casing on Windows:** the same node exists under both `nexushq/` and `NexusHQ/` (`database.types.ts#Database`),
and under both `nexushq-portfolio` and `NexusHqPortfolio` after a folder rename, so history and descriptions get
duplicated.

- **Fix:** normalise case in node ids on case-insensitive filesystems, and add a "re-root" tool for folder renames
  that keeps history.

**`rename_node` collisions:** if `edit_node` has already created the new-named node, the rename can't take that id
(`#appliedMigrations_renamed`).

- **Fix:** let `rename_node` merge into an existing node, or have `edit_node` spot a same-shaped replacement and
  offer a rename.

**Other identity problems:**

- `scoutPrompt` and `TOOLS` share a wrong description ("Classifies search intent…").
- `recordProposalsAsBids` showed `is_new_to_graph: true` even though it already existed.
- Merge conflict markers in a file confused AST matching and produced phantom nodes.
- A nested function declaration made `edit_node` show sibling nodes as removed.

## 5. Windows EPERM on the scratchpad rename [12 reports]

**What happens:** `edit_node` and `commit_changes` throw `EPERM` renaming `history_scratchpad.json.*.tmp`. This
happens most often when edits on the same file run in parallel, or when another session or antivirus software holds
the file. The file is written but the edit may not be staged.

**Fix:**

- Retry the rename with backoff.
- Run writes to the same file one at a time internally.
- If staging still fails, say clearly that the file was written but not staged, and suggest `stage_change`.

## 6. `edit_node` output size and repetition [~30 reports]

**What happens:**

- Every edit returns the full `prior_history`, including the same entry twice when one commit covered several nodes.
  Agents reported this 5 times for one function in one task.
- The out-of-scope reminder for `.html`/`.css` files repeats on every call.
- `replace_all` returns one diff per occurrence.
- `search_nodes` with a broad pattern returned 60,581 characters and went past the tool output limit.

**Fix:**

- Show history once per node per session, without duplicates.
- Show one reminder per file per session.
- Add a `verbose` flag, so the default response is just the diff, the real callers (names only) and the pending
  count.
- Cap the total size of `search_nodes` output, and leave `nodes_touched` out of compact workflow matches.

## 7. Write-path gaps that push agents to other tools [~56 mentions of binary/asset/screenshot]

| Gap                                                                                                                                               | Fix                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Binary files (`.glb`, screenshots, converted images) can't be recorded                                                                            | Add `register_asset(path, source, notes)`: store a hash plus where it came from, not the bytes                                                           |
| No delete for whole files (one cleanup needed 51 `deprecate_node` calls plus an `mv`)                                                             | Add `delete_file` that deprecates every node in the file automatically                                                                                   |
| No rename for non-code files                                                                                                                      | Add `rename_file`                                                                                                                                        |
| `stage_change` needs a unique substring, which is awkward for generated files and lockfiles; on `package-lock.json` it hit a regex stack overflow | Add `whole_file: true` to take a snapshot from disk; never compile file content into a regex                                                             |
| Several edits to one file take 9–14 separate calls                                                                                                | Accept an `edits: [{old,new}]` array, like the artifact `edit_version` tool                                                                              |
| A new file with several symbols needs a separate `add_description` with node ids copied from the output                                           | Accept a `descriptions: {symbolName: text}` map on `edit_node`; when a description is ambiguous, give it to the single new symbol instead of dropping it |
| Descriptions get lost when a staged node is edited again                                                                                          | Keep them across staged revisions                                                                                                                        |
| `edit_node` refuses `.devsmind/workflows/*` docs                                                                                                  | Allow edits to workflow docs, or add `workflow_update_doc`                                                                                               |
| A missed `old_string` gives no hint                                                                                                               | Show the closest matching region and the first character that differs                                                                                    |
| `\uXXXX` in `new_string` is unescaped silently                                                                                                    | Warn, or keep it as written                                                                                                                              |

## 8. Reading gaps [~14 reports, plus many "Read instead" entries]

| Gap                                                                                           | Fix                                                                                                                    |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Large functions (`runFindJobs` is about 400 lines)                                            | Let `get_node_code` take `lines: [a,b]` or `match: regex`                                                              |
| Reading several small related functions takes one call each                                   | Let `get_node_code` take a `node_ids[]` array                                                                          |
| Markdown, SQL migrations, `package.json` and JSON config aren't readable as context           | Index SQL migrations (tables, columns, RLS policies) as nodes; give `search_nodes` a scoped read of a Markdown section |
| Workflow docs come back only as paths                                                         | Include small docs in the `workflow_get_context` response                                                              |
| Searches return nothing in excluded or legacy folders                                         | Say which folders were excluded instead of implying the pattern exists nowhere                                         |
| Past whole-file edit snapshots can't be searched (one agent parsed 10 MB of JSON with Python) | Add regex search over before/after snapshots                                                                           |

## 9. Checking after edits [requested repeatedly; also seen this session]

Agents always run `tsc` or `node --check` themselves. In this session, `edit_node` didn't flag that removing the
DIAMOND alert left `import { notify, esc }` unused in `scout-mcp.ts`.

**Fix:**

- After an edit, flag imports or symbols that became unused, and offer `deprecate_node` when a function loses its
  last caller.
- Optionally run the project's type check on the files touched and return the diagnostics.

## 10. Workflows and sessions

- A workflow binding was lost when the MCP server reconnected. **Fix:** keep the binding per `session_id` on disk.
- `start_session` suggested an unrelated workflow. **Fix:** match the suggestion on the session label.
- `workflow_list` should show the step count and the last step summary.
- `search_nodes` returned steps whose nodes are deprecated without marking them. **Fix:** mark deprecated nodes, and
  flag results that belong to a different workflow from the one bound.
- `start_session`'s description says reads need a session, which conflicts with the read tools and CLAUDE.md.
  **Fix:** make the wording consistent.
- Warn when the working tree has modified files that no session recorded (one earlier session left a feature
  unrecorded).
- Warn when another session added files in the same folder recently, such as a new migration.

## 11. The commit process: keep it, make feedback lighter

The `session_id` → `edit_node` → `commit_changes` flow is deliberate:

- Each request becomes one entry you can undo, with its diffs, in the local view.
- Several clients (Claude Code, Antigravity and others) can run at the same time against one server, so the session
  id has to come from the agent.

**Keep:**

- `session_id` required on every write.
- `what_changed` / `why` / `goal` required on every commit. They're what you read later in the view.

**Change:**

- About two thirds of the graph feedback entries are a bare "none" (graph problems: 161 entries; edge problems: 138).
  Requiring all 5 fields on every commit produces filler answers.
- Proposal:
  - Make `feedback` **optional** on small commits.
  - **Require** it only when a commit touches more than 3 nodes or more than 2 files, or creates new nodes.
  - Optionally merge the fields into one `problems` field and sort it into categories on the DevsMind side.
- Update the `commit_changes` description and the CLAUDE.md template at the same time, or agents will keep filling
  in every field.

---

## What agents said works well

- **`prior_history` and recorded reasons.** This is the most-praised feature: it explains _why_ code is the way it
  is, which git can't. For example, it confirmed the DIAMOND alert had been deliberately simplified before it was
  removed.
- **Scoped `search_nodes`.** It often found an existing component or action to reuse (`reorderRows`, the
  testimonial components, the article loader) instead of agents building a duplicate.
- **`get_node_code` with `graph_depth`.** When the edges were correct, one call replaced reading 3 to 4 files.
- **The session, commit and undo log in the local view.** It gives a reviewable, revertable record per request.

## Tasks that are out of scope (no fix needed)

Live database rows, browser and runtime checks (headless Chrome, Blender), package installs and web research will
always happen outside DevsMind. These make up a large share of the `dropped_and_why` entries and aren't tool gaps.
