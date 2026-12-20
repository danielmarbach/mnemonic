# mnemonic — Agent Context

⚠️ **WHEN WORKING ON MNEMONIC: Always test changes with local MCP server first (`npm run mcp:local` or `scripts/mcp-local.sh`)**

A personal MCP memory server. Stores LLM memories as plain markdown in a git repo with gitignored embeddings via configurable providers. Ollama is the local default; OpenAI-compatible, OpenAI, and Gemini providers are environment-configured. No database or permanent services required.

## Dogfooding protocol

When working on mnemonic itself:
- Rebuild first: `npm run build`
- Use local MCP: `npm run mcp:local` or `scripts/mcp-local.sh`
- Use project-scoped `mnemonic` MCP for memory operations
- Exercise features through MCP tools (`remember`, `update`, `get`, `relate`, `recall`)
- Mnemoize decisions and findings through MCP (never write `.mnemonic/` files directly)
- For reproducible dogfooding, prefer the isolated dogfood runner (`scripts/run-dogfood-packs.mjs --isolated`) over the live project vault — it copies notes into a temporary workspace and cleans up afterward
- To dogfood packs against an uninstalled build, set `MNEMONIC_ENTRYPOINT=build/index.js` (the spawn function resolves it relative to `process.cwd()`). Without it, the runner spawns the globally installed `mnemonic` binary.
- Standalone dogfood scripts at `tests/dogfood-semantic-patch.mjs` exercise specific features directly against `build/index.js`.
- `scripts/dogfood-document-source.mjs` (Pack D) dogfoods the read-only document-source attachment feature end-to-end (add -> sync -> recall -> get -> mutation rejection) against the local build in an isolated temp environment. Run with `node scripts/dogfood-document-source.mjs` (12 checks; exits non-zero on failure).
- When spawning the local build directly via stdio, do NOT set `DISABLE_GIT` if working with a project vault — git is required for project identity resolution. Pass `VAULT_PATH=<cwd>` or omit it to auto-discover.

### Session start

Before doing any substantive work:
1. Resolve the active project context first; if you are in a repo, treat its absolute working directory as required input for project-scoped memory operations.
2. Call `project_memory_summary` with `cwd` to orient on what's already known.
3. Call `recall` with `cwd` and a broad query to surface relevant prior context.
4. After orientation, recover working-state: call `recall` or `recent_memories` with `lifecycle: temporary` to restore in-progress work.

### Before capturing

Before calling `remember`:
1. **Discover canonical tags when needed** — if tag choice is ambiguous, call `discover_tags` with `cwd` plus note context (`title`, `content`, or `query`) to get compact, note-specific suggestions.
   - Prefer suggested high-usage tags when they fit the note.
   - Use `isTemporaryOnly: true` tags cautiously — they may be cleanup candidates.
   - Use `mode: "browse"` only when you intentionally need broader inventory output.
   - Create new tags when genuinely novel, but prefer canonical forms when they exist.
2. `recall` first — if a related note exists, call `update` instead to avoid fragmentation.
3. Treat note creation as the attention filter: capture decisions, outcomes, corrections, durable constraints, and validated learnings; skip routine low-signal chatter.
4. Consider lifecycle: use `lifecycle: temporary` for plans and WIP; use `permanent` for decisions and durable knowledge.
5. If you've made several closely-related captures in this session, consider `consolidate` before wrapping up.
6. Write the note summary-first: put the main fact, decision, or outcome in the opening sentences, then follow with supporting detail.
7. Pass `cwd` for anything about the current repo. Prefer omitting `scope` on writes: the saved project policy is authoritative when one exists, and an explicit `scope` that contradicts it triggers a user confirmation (or an error asking you to omit `scope` / pass `scopePolicyOverride: true` only when the user explicitly requested the deviation).
8. Omit `cwd` only for truly cross-project or personal memories; missing `cwd` makes the note global and unassociated.
9. After `remember`, `update`, `move_memory`, or consolidation writes, inspect the returned structured persistence status before doing extra verification calls. It tells you the note path, embedding path, embedding outcome, and git commit/push outcome, including when push is intentionally skipped by config.
10. Memory work is not complete after `remember`, `update`, or `consolidate` alone. If the note extends, implements, or was informed by an existing note surfaced via `recall`, `list`, `recent_memories`, or `get`, explicitly decide whether to `relate` or `consolidate` before finishing.
11. Default stance: if a note continues a prior design, bug, decision, or implementation arc, create a relationship unless there is a concrete reason not to. Treat skipped relationships as something you should be able to justify, not as optional cleanup.

### Choosing note lifecycle

When storing a memory, choose the lifecycle intentionally:

- Use `lifecycle: "temporary"` for working-state notes that mainly help during active execution and will likely lose value once the work is complete. Examples: accepted implementation plans, WIP checkpoints, temporary investigation state, draft next steps, unvalidated future ideas and design options not yet chosen.
- Use `lifecycle: "permanent"` for durable knowledge that future sessions should keep even after the current task is done. Examples: decisions and rationale, discovered constraints, bug causes, workarounds, architecture notes, reusable lessons.
- If unsure, prefer `permanent`.
- Roles and tags are separate from lifecycle. Roles are optional prioritization hints, not schema; mnemonic still works without them; inferred roles are internal-only; prioritization is language-independent by default.
- `role: plan` does not imply `temporary`.
- Tags like `plan`, `wip`, and `completed` are descriptive only. They do not control cleanup behavior.

### RPIR workflow roles

When running Research -> Plan -> Implement -> Review workflows:

- Create one request root note with `role: context`, `lifecycle: temporary`, `tags: ["workflow", "request"]`.
- Use `role: research` for research artifacts and `role: review` for review artifacts.
- Keep one current plan note per request using `role: plan` and update or supersede it as work evolves.
- For apply/task notes, do not add new roles: use `role: plan` for executable steps and `role: context` for observations/checkpoints; tag both with `apply`.
- Keep relationships sparse and immediate-upstream only: research -> request, plan -> request/research, apply -> plan, review -> apply/plan, outcome -> plan.
- Use `mnemonic-rpi-workflow` prompt for stage protocol and handoff conventions; use `mnemonic-workflow-hint` for memory-tool usage protocol.

### Capture triggers

Default to capturing important context through MCP without waiting to be reminded. In particular, capture when any of the following happens:

- A design or implementation decision is made and there is a clear "why"
- A bug, CI failure, portability issue, or environment trap is discovered
- A workaround or temporary constraint is introduced
- A plan is explicitly accepted, rejected, narrowed, or deferred
- Dogfooding reveals behavior that differs from assumptions
- New testing or CI conventions are established
- A migration, data-shape, or operational constraint is clarified

### End-of-task memory check

Before finishing substantial work on mnemonic, quickly check:

- What should future work remember about this change?
- Was any option deliberately rejected and why?
- Did CI, local dogfooding, or production-like use reveal a non-obvious lesson?
- Is there a new convention that should be documented in memory or `AGENT.md`?

If the answer to any of these is yes, capture it through MCP before wrapping up.

### Memory hygiene

Consolidate when:
- 3+ notes on the same topic have accumulated from incremental captures
- A feature or bug arc is complete and related notes can be synthesized into one
- `memory_graph` shows a dense cluster of tightly-related nodes

Consolidate by deduplicating overlap while preserving unique evidence. Do not aggressively summarize away factual detail.

Use `consolidate` strategy `supersedes` to preserve source history (sources remain with `supersedes` relationship, cleanable later via `prune-superseded`); use `delete` to remove sources immediately.

When consolidating:
- If all source notes are `temporary`, prefer delete behavior so the temporary scaffolding disappears once the durable note exists.
- Consolidated notes should be `permanent` by default.
- Forgetting is explicit: lifecycle, `supersedes`, `delete`, and `prune-superseded` guide cleanup; mnemonic does not auto-expire memories.

When calling `update`:
- Preserve the existing lifecycle unless you are intentionally changing it.
- Do not switch a note between `temporary` and `permanent` implicitly.

### Theme guidance

Themes in `project_memory_summary` are hints, not fixed categories:

- Themes emerge from your project's vocabulary — no predefined schema.
- "other" means the note didn't match any current theme — this is normal.
- Use `discover_tags` to find canonical tags before creating new ones.
- Always start with `project_memory_summary` to orient on existing context.

### Documentation upkeep

- `ARCHITECTURE.md` is the canonical high-level map of the system; update it whenever control flow, source layout, vault behavior, data model, CI/MCP operational patterns, or major architectural decisions change
- Keep `ARCHITECTURE.md`, `AGENT.md`, `README.md`, and `SYSTEM_PROMPT.md` aligned: architecture detail in `ARCHITECTURE.md`, agent workflow rules in `AGENT.md`, reader-facing overview links in `README.md`, and the agent system prompt in `SYSTEM_PROMPT.md`
- When a new concept is easier to understand visually, add or refresh a Mermaid diagram in `ARCHITECTURE.md`

**Changelog guidelines:**
- Keep entries concise — 1-2 sentences max per bullet
- Implementation details (retry logic, concurrency protection, internal parameters) belong in commit messages, not changelog
- Match the verbosity level of existing entries (e.g., 0.7.0 uses brief 1-sentence bullets)
- Preserve API changes as brief reference bullets

- `docs/index.html` is the GitHub Pages landing page; keep it current whenever tools, features, or the dogfooding notes change:
  - Tools table in the **Tools** section must reflect the current tool inventory (same as README.md and AGENT.md)
  - The **Dogfooding** section shows real notes from `.mnemonic/notes/` — refresh card content if those notes are updated or replaced
  - Configuration table (`VAULT_PATH`, embedding provider variables, `DISABLE_GIT`) must match env vars in code and README.md
  - The setup snippets must stay in sync with README.md
  - The hero terminal shows a real `recall` result — update if the note it references changes significantly

**Troubleshooting:** If a tool call is silently dropped (only the initialize response arrives, exit 0), recall note `mcp-stdio-protocol-each-json-rpc-message-must-be-one-line-7a4c9438` for the correct shell invocation pattern.

## Git commit message protocol

All memory-modifying tools follow standardized commits via `formatCommitBody()` in `src/index.ts`:

```
tool(action): Brief description

Human-readable summary.

- Note: <id> (<title>)
- Notes: <count> notes affected
  - <id-1>
  - <id-2>
- Project: <project-name>
- Scope: project|global
- Tags: <tag1>, <tag2>
- Relationship: <from-id> <type> <to-id>
- Mode: <mode>
- Description: <additional context>
```

### Tool conventions

| Tool | Subject format | Summary source | Body fields |
|------|----------------|----------------|-------------|
| `remember` | `remember: <title>` | `summary` param or first sentence | Summary, Note, Project, Scope, Tags |
| `update` | `update: <title>` | `summary` param or "Updated X, Y, Z" | Summary, Note, Project, Tags |
| `forget` | `forget: <title>` | "Deleted note and cleaned up N reference(s)" | Summary, Note, Project |
| `move` | `move: <title>` | "Moved from X-vault to Y-vault" | Summary, Note, Project |
| `relate` | `relate: <title1> ↔ <title2>` | Context of relationship | Summary, Note, Project, Relationship |
| `unrelate` | `unrelate: <id1> ↔ <id2>` | Context of removal | Summary, Note, Project |
| `identity` | `identity: <project> use remote <remote>` | "Use X as canonical project identity" | Summary, Project |
| `consolidate` | `consolidate(<mode>): <title>` | `mergePlan.summary` or "Consolidated N notes" | Summary, Note(s), Project, Mode |
| `consolidate` (prune-superseded) | `prune: removed N superseded note(s)` | "Pruned N superseded notes" | Summary, Note(s) |
| `policy` | `policy: <project> default scope <scope>` | "Set default scope to X" | Summary, Project |

**LLM summary format:** Imperative mood, 50-72 chars, explain "why" not "what".

## Design decisions

### Markdown + YAML frontmatter
- Human-readable, git-diffable, one file per note (isolated conflicts), no lock-in

### Embeddings gitignored
- Derived data, recomputable; avoids binary merge conflicts
- The `sync` MCP tool backfills missing local embeddings on every run
- Calling `sync` with `force: true` rebuilds all embeddings when needed
- Provider configuration is environment-only; API keys must never be stored in notes, embedding records, vault config, or git
- Changing provider/model/dimensions requires calling the `sync` MCP tool with `force: true`; incompatible vectors are skipped rather than compared

### Project scoping via git remote URL
```
git@github.com:acme/myapp.git → github-com-acme-myapp
https://github.com/acme/myapp → github-com-acme-myapp
```
Ensures consistency across machines: SSH and HTTPS clones of one repo share one id. Vaults created before 1.0 stored HTTPS projects as `https-github-com-acme-myapp`; the `normalize-project-ids` migration rewrites only the `https-`/`http-` prefixes in note frontmatter and `config.json`, including in project vaults without a `config.json` (`list_migrations` and the startup warning show it as pending for the project vaults loaded in the session; `execute_migration` runs it, and `mnemonic migrate --cwd=<repo>` runs it for a specific repository), and reads already map the old ids to the canonical one before the migration runs. New main and project vaults record their schema version at creation. Default remote is `origin`; for forks, `set_project_identity` can switch identity resolution to another remote such as `upstream`. Fallback: git remote → git root folder → directory name.

### Project-boosted recall
When `recall` called with `cwd`, project notes get a small **tiebreaker boost** (not hard filter). Keeps global memories accessible while prioritizing project context.

### Temporal recall
- `recall` supports opt-in temporal enrichment via `mode: "temporal"`
- Semantic ranking still happens first; git history is fetched only after top matches are selected
- Default recall behavior and latency expectations stay unchanged when temporal mode is not used
- **Use temporal mode when:**
  - Asking "what changed?" or "how did this evolve?"
  - Investigating "did this decision change or get refined over time?"
  - Understanding note evolution patterns without reading full git history
- **What you get:**
  - Per-change descriptions (`changeDescription`): "Expanded the note with additional detail", "Minor refinement to existing content."
  - Note-level history summaries (`historySummary`): "The core decision remained stable while rationale and examples expanded.", "The note was connected to related work through incremental updates."
  - Semantic categories: create, refine, expand, clarify, connect, restructure, reverse, unknown
- **Important:** Temporal output is interpretive and bounded—mnemonic explains what kind of change happened using structural/statistical signals, not raw diffs. Do not expect patch content by default.
- `verbose: true` adds richer whole-commit stats-based context only; do not expect raw or partial diffs
- **Guidance:** summary first, recall next, temporal only when evolution matters

### Multi-vault architecture
- **Main vault** (`~/mnemonic-vault`): Private global memories, own git repo
- **Project vault** (`<git-root>/.mnemonic/`): Project-specific memories, committed to project repo
- **Attached vaults**: Read-only external repos linked as federated knowledge sources via `add_attachment`

### Attachment architecture
- Attached repos default to **read-only**; set `writable: true` on `add_attachment` to enable write-through
- **Document-source attachments**: use `kind: "document-source"` on `add_attachment` to index external repository markdown files as read-only document retrieval sources. These do not create a vault, do not require `.mnemonic/notes`, and never write to the source repository. Documents are extracted, chunked, and indexed into atomic generations during sync. Document chunks appear in recall results alongside memory results. All mutation tools reject document-source entity references.
- **Writable attached vaults**: when an attachment is marked writable, `remember`, `update`, `forget`, `relate`, `unrelate`, `consolidate`, `move_memory` can modify notes in the attached vault; commits push to the branch specified by `pushBranch` (or the attachment's `branch` if `pushBranch` is omitted); protected-branch policy from the consuming project applies
- **Cross-vault relationships**: notes in different vaults can be related; the `Relationship` type includes a `vaultPath` field indicating which vault the related note lives in
- `add_attachment` links an external repo by `localPath` (supports `~` expansion); optional `branch`, `vaultFolder`, `writable`, and `pushBranch` select branch, sub-vault, write access, and push target
- `remove_attachment` removes by `projectSlug`; `list_attachments` shows all attachments with status
- `set_attachment_enabled` toggles an attachment on/off without removing config; `set_attachment_branch` changes the branch
- Max attachments per project: 5 (configurable via `maxAttachmentsPerProject` in project memory policy)
- Storage label format: `attached:<slug>/.mnemonic`
- `list`, `recall`, `where_is_memory` accept `storedIn: "attached"` to filter attached-repo audit; `storedIn: "any"` includes all vaults including attachments
- `sync` fetches attached repo branches and reconciles embeddings in the same call
- Auto-sync: attached vault branches are also fetched when the consuming project switches branches (via `ensureBranchSynced`); stale embeddings are removed after tip changes
- `localPath` in attachment config supports `~` notation for portability; paths are expanded at resolution time via `expandHomePath`; stored config uses `collapseHomePath` to make paths shareable across machines
- Session-scoped note cache uses git-ref reads; cache is invalidated after writes to writable attached vaults; fail-soft when an attached repo or branch is unavailable
- Attached vault notes are included under `scope: "project"` (even though their `note.project` differs) and excluded from `scope: "global"`
- Attached vault notes receive a moderate boost in recall scoring (less than project-local notes, more than global notes)

### Routing rules
- `cwd` identifies project context (separate from write location)
- Treat `cwd` as mandatory for project-specific `remember`, `recall`, `update`, `move_memory`, `get`, `list`, and `sync` calls
- `remember` + `scope: "project"` → project vault (creates `.mnemonic/`)
- `remember` + `scope: "global"` → main vault (keeps project in frontmatter)
- `scope` omitted (writes) → use saved policy or fallback to `project` with `cwd`
- Explicit `scope` contradicting the saved policy → nothing is written: MRTR clients get a user confirmation prompt, legacy clients an error listing `scopePolicyOverride: true` as the explicit-deviation escape hatch; an "ask" policy conflicts with any explicit `scope`
- Successful writes record the governing policy: `[policy=global]` in the result text (or `[policy=global→project, override]`) and `policyScope` in structured output
- `recall` with `scope` omitted and a detected project → derived `all` with project-anchored precision: weakly-matching unassociated global notes are held back from the semantic channel unless `alwaysLoad`-curated, strongly matching, or admitted via lexical/graph evidence; suppressed matches are reported and an empty pool widens back to everything. Explicit `scope` values never gate.
- Explicit `scope: "global"` on recall → main-vault notes by location: project-tagged personal notes are included ("repo you don't own" case), attached vault notes are excluded
- Read tools without `cwd` (`recall`/`list`/`recent_memories`/`memory_graph`) → main vault only, with a hint telling the caller to pass `cwd`; `get`/`update`/`forget`/`where_is_memory` add the hint to not-found responses
- Policy `ask` → ask: "Project vault" or "Private main vault"
- Only set `defaultScope` when the user chose one; setting other policy fields never saves a scope, and `clear: ["defaultScope"]` removes one
- `remember` without `cwd` → main vault
- `move_memory` main-vault → project-vault rewrites `project` / `projectName` from `cwd`
- `move_memory` project-vault → main-vault preserves project association while changing storage
- `move_memory` destination accepts `target` (`main-vault`/`project-vault`) or the `scope` alias (`global`/`project`); `target` also accepts both vocabularies
- project-vault commits from mutating tools (`remember`, `update`, `forget`, `move_memory`, mutating `consolidate`) honor protected-branch policy (`ask` | `block` | `allow`)
- `recall`, `list`, `get`, `sync` → project vault first, then main
- `relate`/`unrelate`/`forget` → any vault, commit per vault
- Main vault's own git repo excluded from detection (`isMainRepo()` guard)

### Main vault config
Machine-local settings in `~/mnemonic-vault/config.json`. Survives sessions without becoming memory notes. Includes `reindexEmbedConcurrency`, `mutationPushMode` (`all` | `main-only` | `none`), per-project policy defaults (write scope, consolidation mode, protected-branch behavior/patterns, `maxAttachmentsPerProject`), and optional project-identity remote overrides for fork workflows.

### Bidirectional sync

The `sync` MCP tool does: fetch/pull/push when a remote exists, plus embedding backfill on every run. Passing `force: true` rebuilds all embeddings. Single call, linear history. Syncs main vault; pass `cwd` for project vault too. Mutating tools may skip auto-push based on `mutationPushMode`, but `sync` remains the explicit catch-up path.

`sync`, branch-triggered auto-sync, and recall's embedding backfill send `notifications/progress` only when the request carries `_meta.progressToken`. Progress is informational; the tool result remains authoritative.

### MCP output style
Optimized for LLM consumption:

**Output rules:**
- Compact, semantically explicit text over structured payloads
- Always name **project association** and **storage location**
- Use stable labels: `project:`, `stored:`, `policy:`, `updated:`
- Answer first, then detail
- Shallow lists grouped by purpose
- Structured responses only if text fails repeatedly

**Token-efficiency:**
- Clarity first, tokens second
- Concise defaults, opt-in detail
- One summary tool over multiple calls
- Compress counts/state into single readable lines
- Don't over-shorten labels

**Formatting:**
- Short headings for orientation
- Bullets for enumerations/state
- Consistent wording for `project`, `scope`, `stored`, `policy`
- Explicit phrases: `project: mnemonic`, `stored: main-vault`

## Architecture

`ARCHITECTURE.md` is the canonical system map. Read it before making structural changes.

Keep these high-level anchors in mind:

- `src/index.ts` is the MCP entry point and orchestration layer
- `src/vault.ts` routes between the main vault and project vaults
- `src/storage.ts` owns markdown notes and embedding JSON persistence
- `src/git.ts` makes git part of normal mutating behavior
- `src/migration.ts` owns schema evolution and dry-run-first migration flow
- `src/cache.ts` owns the active session project cache: one in-memory `SessionProjectCache` per project, keyed by project ID; invalidated on every write-path tool
- `src/role-suggestions.ts` infers role and importance from structural signals; never writes to frontmatter
- `src/temporal-interpretation.ts` classifies and summarizes git history entries; called as post-processing after temporal history retrieval
- `src/recall.ts` and `src/consolidate.ts` hold behavior that intentionally stays lightweight instead of introducing heavier runtime state

## Prompts

| Prompt | Description |
|--------|-------------|
| `mnemonic-rpi-workflow` | Optional. Returns the RPIR stage protocol and conventions: request root note pattern, stage checklists, apply/task split, sparse relationship conventions, subagent handoff contract, and commit discipline. |
| `mnemonic-workflow-hint` | Optional. Returns a compact decision protocol: use `recall` or `list` first, inspect with `get`, update existing memories, remember only when nothing matches, then organize with `relate`, `consolidate`, or `move_memory`. It also reinforces summary-first orientation via `project_memory_summary`, recovery of temporary working state only after orientation, and that roles are optional hints while lifecycle remains separate. |

## Served skills

`src/skills.ts` publishes every folder under `skills/` over the MCP Skills extension (SEP-2640) at startup. Loading is fail-soft: a missing folder or invalid skill is logged and skipped, never fatal. `SKILL.md` frontmatter must be strict YAML (quote values containing `: `); `tests/skills.unit.test.ts` loads every bundled skill in strict mode to catch that.

## Skills

Skills are loaded via the `skill` tool and extend agent capabilities with specialized knowledge and workflows.

| Skill | Description |
|-------|-------------|
| `typescript-code-review` | TypeScript code review with focus on making invalid states unrepresentable (branded types, discriminated unions, `never` exhaustiveness, `satisfies`). Covers type safety, security, performance, and code quality. |

## Tools

⚠️ **When adding new tools**: Always document them in both the Tools table below AND in README.md. Keep the tables in sync and sorted alphabetically.

| Tool | Description |
|------|-------------|
| `add_attachment` | Add an external repository as a federated knowledge source; requires `localPath`, optional `branch`, `vaultFolder`, `writable`, and `pushBranch`. Use `kind: "document-source"` to index markdown files as read-only document retrieval sources with `root`, `include`, `exclude`, and `acceptedMediaTypes`. |
| `consolidate` | Merge and analyze overlapping notes; classification (lineage/duplicate-pressure/unique-evidence-risk/supersession-pressure) and maintenance warnings |
| `detect_project` | Resolve `cwd` to stable project id via git remote URL |
| `discover_tags` | Suggest canonical tags for a note; `mode: "browse"` opts into broader inventory output |
| `execute_migration` | Execute a named migration (supports dry-run) |
| `forget` | Delete note + embedding, git commit + push, cleanup relationships |
| `get` | Fetch one or more notes by exact id; `includeRelationships: true` adds bounded 1-hop previews. Also resolves `doc:` and `chunk:` retrieval handles for exact document content from indexed document-source attachments. |
| `get_project_identity` | Show effective project identity and remote override |
| `get_project_memory_policy` | Show saved write scope, consolidation mode, protected-branch settings, and `maxAttachmentsPerProject`, plus `effective` values in force after fallbacks |
| `list` | List notes filtered by scope/tags/storage, one page at a time (`limit` default 50, max 200; current project first, then other projects, then global, alphabetical by title). `total` counts all matches; pass `nextCursor` back as `cursor` with the same filters for the next page. Prefer `recall` over paging through everything. `storedIn: "attached"` filters to attached-repo notes only, `storedIn: "any"` includes attachments |
| `list_attachments` | List all attached repositories for the current project with status (enabled, path-exists, branch, note count) |
| `list_migrations` | List available migrations and pending count |
| `memory_graph` | Show compact adjacency list of relationships |
| `move_memory` | Move note between vaults without changing id |
| `project_memory_summary` | Session-start entrypoint: themes, anchors, orientation, maintenance warnings, and working-state recovery hints |
| `recall` | Semantic search with optional project boost plus `temporal` and `workflow` modes. Default `detail: "brief"` shows each note's summary and best-matching passage, not the body: call `get` with the listed ids before updating or quoting a note (`detail: "full"` inlines bodies at a much higher token cost); `storedIn: "attached"` filters to attached-repo notes. Returns `documentChunks` from document-source attachments alongside memory results for project and all scope. Omitted `scope` with a detected project derives project-anchored precision (weak global matches gated; alwaysLoad/strong/lexical/graph-linked notes still surface; explicit `all` ungated). |
| `recent_memories` | Show most recently updated notes for scope |
| `remember` | Write note + embedding; `cwd` sets context, `scope` picks storage (prefer omitting so the saved policy governs; contradicting it requires confirmation or `scopePolicyOverride`), `lifecycle` picks temporary vs permanent |
| `relate` | Create typed relationship between notes (bidirectional) |
| `remove_attachment` | Remove an attached repository; requires `projectSlug` of the attachment |
| `set_attachment_branch` | Change the branch an attached repository reads from; requires `projectSlug` and `branch` |
| `set_attachment_enabled` | Enable or disable an attached repository without removing config; requires `projectSlug` and `enabled` |
| `set_project_identity` | Save which git remote defines project identity |
| `set_project_memory_policy` | Save project policy defaults (scope, consolidation mode, protected-branch behavior/patterns, `maxAttachmentsPerProject`); fields are independent, `clear` removes saved fields |
| `sync` | MCP tool for git sync when remote exists plus embedding backfill always; also fetches attached repo branches and reconciles embeddings; indexes document-source attachments from a pinned git revision; `force: true` rebuilds all embeddings; sends `notifications/progress` when the request carries `_meta.progressToken` |
| `unrelate` | Remove relationship between notes |
| `update` | Update note content/title/tags/lifecycle; re-embeds when content changes |
| `where_is_memory` | Show note's project association and storage location; `storedIn: "attached"` for attached-repo notes |

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `VAULT_PATH` | `~/mnemonic-vault` | Vault location |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama server |
| `EMBED_MODEL` | `nomic-embed-text-v2-moe` | Embedding model |
| `EMBED_MAX_CHUNK_CHARS` | `4000` | Max chars per document-source chunk (200–100000); non-default invalidates chunk generations |
| `EMBED_TIMEOUT_MS` | `120000` | Per-request embedding timeout (1000–600000 ms); a timed-out embed is skipped like any other embedding failure |
| `DISABLE_GIT` | `false` | Skip git ops if `"true"` |
| `MNEMONIC_TOOLSET` | `full` | `core` registers only recall, get, remember, update, relate, list, sync, project_memory_summary and consolidate; unknown values fall back to `full` |

The server sends a short usage protocol as MCP `instructions` (`src/server-instructions.ts`). Keep it naming core tools only; in `core` mode it adds a line saying which tools need `MNEMONIC_TOOLSET=full`. When a tool is added, register it in `TOOL_REGISTRATIONS` (`src/tools/index.ts`) and decide whether it belongs in `CORE_TOOLS` (`src/toolset.ts`).

## Stack

- **TypeScript** (Node16, ES2022)
- **@modelcontextprotocol/sdk** — MCP server
- **simple-git** — git operations
- **gray-matter** — markdown frontmatter parsing
- **zod** — schema validation
- **Ollama** (HTTP) — `nomic-embed-text-v2-moe` embeddings via `/api/embed` with truncation enabled

## TypeScript patterns

### Exhaustive switch statements
```typescript
switch (consolidationMode) {
  case "delete":
    // handle
    break;
  case "supersedes":
    // handle
    break;
  default: {
    const _exhaustive: never = consolidationMode;
    throw new Error(`Unknown mode: ${_exhaustive}`);
  }
}
```

### String literal unions
```typescript
type ConsolidationMode = "supersedes" | "delete";
```

Prefer over enums — more lightweight, integrates better with JSON.

### Type inference
Let TypeScript infer when obvious; explicit types for function boundaries and public APIs.

### Unknown for dynamic data
Use `unknown` instead of `any` for external data (APIs, user input). Forces type checking before use.

### Bounded concurrency
Use the shared `mapWithConcurrency` (`src/concurrency.ts`) for "map independent async work over a collection without unbounded concurrency" — including bulk file reads, where the `concurrency` parameter IS the file-descriptor bound (N in-flight `fs.readFile` calls = at most N open descriptors). It preserves input order in the result by construction. Return a value per item and reduce post-loop; express a skip as a sentinel (`null`) filtered after. Do NOT hand-roll `Array.from({ length }, async () => { while (true) { ... } })` worker pools, do NOT mutate shared arrays/Maps from inside the per-item function (that reintroduces nondeterministic completion order), and do NOT use fixed-size `Promise.all` batching for file reads — it is the same FD bound with sync barriers between batches (worse throughput for the same cap), so `mapWithConcurrency` is strictly better.

Keep a hand-rolled (or serial) loop only when the per-item body has an intrinsic side effect on a shared structure that cannot be returned as a value without a tagged-union dispatch that obscures the real axis of change (e.g. `reconcile` in `src/chunk-embedding-storage.ts` unlinking files mid-loop, or `embedGenerationChunks` in `src/document-sync.ts` mutating a shared `gen.chunkEmbeddings` `Map` while iterating). Each call site keeps its own concurrency constant/knob; the bound is domain-specific.

### Single source of truth for repeated sequences
When an exact operation sequence is duplicated verbatim across ≥3 call sites, extract one helper that owns the sequence and reuse it (see `embedNote` in `src/helpers/embed.ts` for the embed → metadata → write sequence). Callers keep their own `attempt("scope:...")` fail-soft wrapper and scope label; the helper is the inner body. Do NOT extract if the sites diverge along their real axis of change — prefer duplication over a parameterized wrapper that hides per-site differences.

## Testing Requirements

### Data format changes MUST have tests
Any change to note format, frontmatter schema, config structure, or relationships requires corresponding tests:

- **New frontmatter fields**: Test reading old notes without the field (should default), test writing new notes (include field), test migration path if needed
- **Field renames**: Test migration that renames field, test both old and new field names during transition period
- **New note versions**: Test `parseNote()` handles missing `memoryVersion` gracefully 
- **Config changes**: Test `MnemonicConfigStore` handles old configs, validates new fields
- **Relationship changes**: Test bidirectional consistency, cleanup on `forget`, validation of types

**Migration testing pattern** (see `tests/migration.test.ts`):
- Test dry-run mode shows correct changes
- Test execute mode modifies notes correctly
- **Test idempotency with `assertMigrationIdempotent()` from `tests/migration-helpers.ts`** — every migration MUST pass this check (run twice, second run modifies nothing). This is required because project vaults may be migrated independently of the main vault's schema version, causing re-runs.
- Test version comparison logic for all version schemes (0.1, 0.2, 1.0, etc.)
- Test error handling for malformed data
- Test per-vault isolation (project vault succeeds, main vault fails = OK)
- When adding a new latest-schema migration, bump `defaultConfig.schemaVersion` in `src/config.ts` at the same time so fresh installs start at the current schema.

**Test files mirrored to source structure**:
- `src/storage.ts` → `tests/storage.unit.test.ts`
- `src/vault.ts` → `tests/vault.test.ts`
- `src/migration.ts` → `tests/migration.test.ts`

### Structured output changes

When adding or modifying any Zod output schema field (`RecallResultSchema`, `RememberResultSchema`, etc.):

- **Add `.describe()` to every new field and sub-field.** Weaker models rely on schema descriptions for correct tool use. A field without a description is invisible to many clients.
- **Update the corresponding tool description `Returns` section.** Stronger models benefit from contextual prose that explains when and how to use the field.
- **Both are required.** Schema descriptions are machine-readable; tool description prose is agent-readable. Neither alone is sufficient.
- **Cross-reference the plan's performance constraints.** No new I/O on cold/fallback paths, fail-soft to `undefined`, optional fields for backward compatibility. These are hard requirements, not suggestions.
- **Add an integration test that parses the real MCP response through the exported schema.** This catches handler/schema drift — a class of bugs where the code produces a shape the schema doesn't validate, or vice versa.
- **Contextual metrics must be populated regardless of caller parameters.** If a field like `recallScopeNoteCount` exists so agents can decide whether to adjust behavior, it must be present in every response where the context is available. Gating it behind incidental conditions (like "only when limit equals default") makes it invisible when agents need it most.

### Text output rendering

- **Every new per-result field renders in text output.** If a field like `signalStrength` appears in structured output, it must also appear in the human-readable text rendering. LLMs consume text output first; structured output is a machine-readable complement.
- **Every new aggregate diagnostic renders in text output.** If recall returns `recallScopeNoteCount`, `diversity`, or `retrievalCoverage` in structured output, include a compact `key: value` summary line in the text header. Agents that don't parse structured content must still see these signals.
- **New text rendering needs integration tests asserting on the text string.** A field that exists only in structured output is invisible to text-only consumers. Each new text-rendered field should have at least one test that matches the text pattern (e.g., `/signalStrength: \d+\.\d+/`).
- **Neither output alone is sufficient.** Text output is agent-readable, structured output is machine-readable. Both must exist for new fields.

**Running tests**:
```bash
npm test                    # all tests
npm test -- <file>          # specific test file
npm test -- --reporter=verbose  # detailed output
```

**CI-safe MCP testing**:
- `tests/mcp.integration.test.ts` should remain CI-safe: use the real `scripts/mcp-local.sh` entrypoint, `DISABLE_GIT=true`, a temp `VAULT_PATH`, and a fake local `OLLAMA_URL` endpoint
- If you add more MCP integration tests, prefer the same hermetic pattern unless you explicitly need end-to-end Ollama verification
- When changing a tool's `structuredContent` shape or zod `outputSchema`, add or update a schema-audit test that parses the real MCP response with the exported schema. Treat handler/schema drift as a regression class to guard explicitly.

**Coverage expectations**:
- Migration code: 100% (users can't fix corrupt vaults easily)
- Storage read/write: 100% (data integrity is critical)
- Vault routing: 90%+ (core to correct note storage/retrieval)
- Frontmatter parsing: 100% (must handle malformed gracefully)

### Dogfooding required
Every data format change must be applied to mnemonic's own `.mnemonic/` vault before merging:
1. Implement change with tests
2. Run migration in dry-run mode
3. Execute actual migration
4. Verify notes correctly updated
5. Commit the migrated notes (shows real-world impact)

### Documentation for new tools
All new MCP tools MUST be documented in both AGENT.md and README.md:

- Add to Tools table in **AGENT.md** (keep alphabetically sorted)
- Add to Tools table in **README.md** (keep alphabetically sorted)
- Document all parameters in AGENT.md with clear types and descriptions
- Update example usage in README.md if applicable
- Run `npm test` to ensure no regressions

**Keep README.md, AGENT.md, and SYSTEM_PROMPT.md in sync** - they serve different audiences (README.md for users, AGENT.md for agents/developers, SYSTEM_PROMPT.md for LLM system prompts).

## Error handling & linting

Use `attempt()` from `src/error-utils.ts` for all fail-soft operations. It auto-logs failures via `debugLog` and returns `Result<T, E>` or a fallback value. Never write raw try/catch for fail-soft paths — use `attempt("scope:label", fn)` instead.

ESLint + Prettier enforce code quality and formatting. Run `npm run lint` to check. Violations fail CI. The ESLint config (`eslint.config.js`) includes domain-specific rules:

- `no-console` (allow `console.error`) — library code uses `debugLog`
- `@typescript-eslint/no-non-null-assertion` — use guards/optional chaining instead
- `@typescript-eslint/only-throw-error` — throw Error instances only
- `no-restricted-syntax` — no enums, no eval/Function constructor, no `as` casts on JSON.parse
- `no-eval`, `no-implied-eval`, `no-new-func` — security
- `prettier/prettier` — formatting enforced via pre-commit hooks

### File-level overrides

- `src/cli/`, `src/startup.ts` — `no-console` off (entry-point diagnostics)
- `tests/` — relaxed unused vars, `any` allowed, `no-console` off
- `scripts/**/*.mjs`, `tests/**/*.mjs` — plain JS globals, no TS rules

## Critical constraints

- **One file per note** — git conflict isolation
- **Embeddings gitignored** — avoid binary merge conflicts; sync backfills them locally as needed
- **Rebase on pull** — linear history
- **Project id from git remote URL** — cross-machine consistency
- **Similarity boost (not hard filter)** — keep global memories accessible
- **`simpleGit()` in `GitOps.init()`** — vault must exist first
- **Project vault in `.mnemonic/`** — shareable via git
- **`isMainRepo()` guard** — prevent main vault from being treated as project vault

## Known limitations

- **Bounded parallel embedding** — small concurrency limit during sync embedding backfill
- **Recall without embeddings is word-based** — if Ollama is down, recall still matches exact wording, identifiers and whole-note words, but conceptual matches need embeddings
- **Embedding provider/model mismatch** — call the `sync` MCP tool with `force: true` to rebuild local embeddings
- **No web UI** — vault is just files; use any markdown editor
