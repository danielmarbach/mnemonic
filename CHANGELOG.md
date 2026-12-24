# Changelog

All notable changes to `mnemonic` will be documented in this file.

The format is loosely based on Keep a Changelog and uses semver-style version headings.

## [1.2.1] - 2026-12-24

### Fixed

- `EMBED_BASE_URL` and `OPENAI_BASE_URL` keep their path, so `https://gateway.example/team` now calls `https://gateway.example/team/v1/embeddings` instead of `https://gateway.example/v1/embeddings`. Base URLs without a path, or ending in `/v1`, work as before. If your base URL has another path that was ignored until now, remove it or make sure the endpoint is served there.

## [1.2.0] - 2026-12-23

### Added

- MCP clients that request progress now show which vault or document source is syncing and how many notes, document files, or chunks mnemonic has processed ([#451](https://github.com/danielmarbach/mnemonic/pull/451)).

### Changed

- Bundled skills now use the `extensions` option introduced for Skills in `@modelcontextprotocol/server` 2.6.0 instead of the deprecated `attach()` method. The server now requires SDK 2.6.0 or later ([#446](https://github.com/danielmarbach/mnemonic/pull/446)).
- The `mnemonic-rpi-workflow` skill is shorter: it drops the canonical graph, the examples and the exact-word requirements, and adds an explicit reminder to research first and stop for confirmation before planning and before implementation ([#449](https://github.com/danielmarbach/mnemonic/pull/449)).

### Fixed

- Loading document content no longer hangs when `git cat-file` cannot open its input and output streams; mnemonic falls back to `git show`.

## [1.1.0] - 2026-12-06

### Added

- `set_project_memory_policy` accepts `clear` to remove saved fields so their fallback applies again, and both policy tools now report the `effective` write scope, consolidation mode, and protected-branch settings ([#417](https://github.com/danielmarbach/mnemonic/issues/417)) - A contribution from @boblangley
- The server publishes its bundled skills (`mnemonic-rpi-workflow`) over the MCP Skills extension, so supporting clients can read them without running `mnemonic-install-skills`. The Docker image now ships them too.

### Changed

- Requires `@modelcontextprotocol/server` 2.4.0 or later, which provides the Skills extension.
- The Docker image runs on Node 26.
- Updated `hash-wasm` to 4.13.0 and `simple-git` to 4.2.1.

### Fixed

- Setting a protected-branch pattern or another policy field no longer saves a default write scope as a side effect, so explicit `global` or `project` writes are not flagged as conflicts and unadopted projects still ask before creating `.mnemonic/` ([#417](https://github.com/danielmarbach/mnemonic/issues/417)) - A contribution from @boblangley
- Saving protected-branch patterns or a consolidation mode without a behavior no longer turns protected-branch confirmation off. Policies that save only a write scope keep allowing commits as before.
- The `mnemonic-rpi-workflow` skill's frontmatter is now valid YAML; strict parsers rejected its unquoted description.
- When a vault commit fails and manual git recovery is allowed, the recovery text now shows a ready-to-run `git -C <checkout> commit -m <subject> -m <body> -- <files>` command, preceded by `git add -- <files>` when staging was what failed. It commits only the attempted files, so staged changes you haven't committed yet stay out of the memory commit. The retry contract's `attemptedCommit` gains an optional `gitRoot` field, the checkout that `files` are relative to ([#418](https://github.com/danielmarbach/mnemonic/issues/418)) - A contribution from @boblangley
- A vault commit rejected without any error output, for example by a pre-commit hook that exits non-zero silently, is now reported as a failed commit with manual recovery guidance. It was previously reported as committed, although nothing was committed and the note stayed staged. Vault commits are also only attempted when the note paths themselves have changes, not when unrelated files elsewhere in the checkout happen to be staged.
- Vault commits honor `GIT_AUTHOR_*` and `GIT_COMMITTER_*` from the launcher environment again, so automation can set the commit identity per run. The `simple-git` 4 upgrade had silently dropped them; other `GIT_*` variables stay filtered ([#419](https://github.com/danielmarbach/mnemonic/issues/419), [#420](https://github.com/danielmarbach/mnemonic/pull/420)) - A contribution from @boblangley
- Reading a note never executes code. A note whose front matter opened with `---js` or `---javascript` was evaluated as JavaScript when any tool read it, so a note pulled from a remote or an attached repository could run code as the server. Such notes are now skipped like other malformed notes.
- A note body that starts with a `---` block is stored as written. Writing such a note moved the block into the note's frontmatter, which dropped it from the body and let its keys (`project`, `role`, `alwaysLoad`, `relatedTo`, ...) overwrite or add note metadata.
- A note whose `title` or `tags` are not text (for example a hand-edited `title: 2024` or `tags: 5`) no longer makes `list`, `recall`, `get`, `recent_memories`, `discover_tags`, `consolidate` and `project_memory_summary` fail for the whole vault. Scalar values are read as text and anything else is ignored.
- A file in `notes/` whose name is not a note id, such as a sync tool's `x (conflicted copy).md` or a macOS `._x.md`, is ignored. It made every listing tool fail, hid the vault from `recall`, and left `forget` with its deletion uncommitted.
- `relate`, `unrelate`, `move_memory` and `consolidate` commit on a protected branch when the project policy allows it. They checked the policy before writing but committed without it, so the commit was blocked as `ask`, the notes stayed modified and uncommitted in the project vault, and rerunning the tool call never converged.
- `move_memory` reports a failed commit in the vault the note moved out of. The result of that commit was discarded, so the move read as committed while the source repository still tracked the note, and the source vault was pushed regardless.
- A note that was forgotten, consolidated away or moved is no longer offered as an auto-relate candidate. `remember` and `update` could link a new note to a note deleted earlier in the session, committing a relationship to an id that no longer exists, and compared against the pre-update text of a note updated in the session.
- Config-changing tool calls that run at the same time (`set_project_memory_policy`, `set_project_identity`, the attachment tools, `sync`) all succeed. They shared one `config.json.tmp` file, so all but one failed with `ENOENT`, and an older snapshot of the config could be the one left on disk.
- A config change made after `execute_migration` or after `sync` pulled the main vault no longer writes back the config the server read at startup. The next policy, identity or attachment change reverted the migration's schema version, so the migration showed as pending again, and discarded settings pulled from another machine.
- Three or more simultaneous `recall`, `get` or `sync` calls on a document-source attachment no longer rebuild its index concurrently. The per-attachment lock let every waiter proceed at once after the first holder finished, so builds could overwrite and delete each other's chunk embeddings and publish generations out of order.
- `sync` handles a pulled note rename, including the delete-and-add of similar text that `consolidate` produces. The old id was counted as pulled and never as deleted, the new id was missing from the result, and the old note's embedding was left behind. Deleted notes whose file name contains a space were dropped from the result.
- `execute_migration` with a named migration no longer moves the vault's schema version past earlier migrations that are still pending. Running a later migration first marked the earlier ones as done, so they never ran and `list_migrations` reported nothing pending. The version now stays put, and a warning names the migrations to run first.
- Attachment entries read from `config.json` are held to the rules `add_attachment` applies. An entry with a path-like `attachmentId`, a `vaultFolder` outside `.mnemonic*`, or an option-like branch name is ignored. A synced or hand-edited config could make `sync` and vault loading create and write files outside the vault and the attached repository.
- Mutating tool calls that overlap in one session no longer lose each other's changes. `remember`, `update`, `forget`, `move_memory`, `relate`, `unrelate`, the mutating `consolidate` strategies and non-dry-run `execute_migration` now run one at a time in arrival order. Three parallel `relate` calls from one note used to leave only one relation on it, and parallel `update` calls could report success while their changes were overwritten.
- `forget` and `consolidate` `execute-merge` in delete mode check the protected-branch policy for every vault whose notes they rewrite while removing references to the deleted note, before changing anything. They only checked the vault holding the deleted note, so a project vault on a protected branch was rewritten without consent and left uncommitted. `forget` also used the forgotten note's project when committing in another project's vault, which blocked the commit under an allowing policy.
- A note without a usable `updatedAt` is no longer re-embedded on every `recall` and `sync`, and no longer shows as updated just now. A missing or unparseable date is now inferred from the note's git history (the first commit's author date for `createdAt`, the last commit's committer date for `updatedAt`), or from the file's timestamps when it has none, instead of the current time. `updatedAt` is never earlier than `createdAt`.
- `OLLAMA_URL` accepts the IPv6 loopback address `http://[::1]:11434`, and no longer treats host names that merely start like a private address, such as `10.example.com`, as private.
- `add_attachment` keeps the `attachmentId` when an attachment of the same kind is added again for the same repository. It generated a new id, which orphaned the stored chunk embeddings of a document-source attachment and broke existing `doc:` and `chunk:` handles.
- `sync` and the automatic sync after a branch change wait for running mutating tool calls before they fetch, pull and push. A pull could rewrite a note between a tool reading it and writing it back, so the tool's commit silently reverted the pulled change. Embedding backfill and document indexing still run alongside other calls.
- `consolidate` checks and commits each vault it cleans references from under that vault's own project policy. It used the policy of the project the call was made from, so a cleanup commit could land on another repository's protected branch without consent, or be blocked although that repository allowed it.
- Embedding requests time out after 120 seconds, configurable with `EMBED_TIMEOUT_MS`. A provider that accepted a request and never answered held the tool call for about five minutes and, because mutating tool calls run one at a time, every later one behind it. The note is still stored and committed, and `sync` embeds it later.

## [1.0.0] - 2026-10-16

First stable release. It includes everything from 1.0.0-rc.1 below.

### Upgrading

Coming from 0.x or an earlier release candidate? This release changes how project ids are derived, so existing vaults need the `normalize-project-ids` migration. After installing:

1. Restart every MCP server that uses mnemonic. A server started before the upgrade keeps writing the old ids.
2. Preview: `mnemonic migrate --dry-run` for the main vault and `mnemonic migrate --dry-run --cwd=<repo>` for each project vault.
3. Apply: `mnemonic migrate` and `mnemonic migrate --cwd=<repo>`, or call `execute_migration` from an MCP client. Changes are committed to the vault; push them yourself if auto-push is off.

Until the migration runs, reads already understand the old ids, so recall keeps working.

### Added

- Homebrew testers can install release candidates with `brew install mnemonic-mcp-prerelease`. It tracks the newest prerelease tag, conflicts with the stable `mnemonic-mcp` formula, and never moves stable users.

### Changed

- The note format, vault layout, MCP tool surface and `mnemonic` CLI are now stable. Breaking changes to any of them bump the major version and ship with a migration that `list_migrations` reports per vault.
- Updated `markdownlint` to 0.42 and `zod` to 4.6.7.

## [1.0.0-rc.1] - 2026-10-11

### Upgrading

This release changes how project ids are derived, so existing vaults need the `normalize-project-ids` migration. After installing:

1. Restart every MCP server that uses mnemonic. A server started before the upgrade keeps writing the old ids.
2. Preview: `mnemonic migrate --dry-run` for the main vault and `mnemonic migrate --dry-run --cwd=<repo>` for each project vault.
3. Apply: `mnemonic migrate` and `mnemonic migrate --cwd=<repo>`, or call `execute_migration` from an MCP client. Changes are committed to the vault; push them yourself if auto-push is off.

Until the migration runs, reads already understand the old ids, so recall keeps working.

### Changed

- Release candidate for 1.0: the note format, vault layout, MCP tool surface and `mnemonic` CLI are considered stable. From 1.0 on, breaking changes to any of them bump the major version and ship with a migration that `list_migrations` reports per vault.
- The `mnemonic-rpi-workflow` skill and prompt gain an autonomous mode (user handoffs become recorded checkpoints when autonomy was granted), a commit hygiene gate with dirty-worktree rules, a review step that classifies failing heuristic checks before touching product code, a phase closeout checklist, and a finish stage that ends with a branch handshake instead of an unauthorized push or merge.
- A repository now has the same project id whether it is cloned over SSH, HTTPS, or any other remote form on any host (`github-com-acme-myapp`), so its memories, policies, and attachments no longer split by clone method. The `normalize-project-ids` migration rewrites the old `https-`/`http-` prefixed ids in notes and config, including in project vaults that never had a `config.json`; see Upgrading above.
- New main and project vaults record their schema version at creation, so a fresh install no longer reports pending migrations it does not need.
- `add_attachment` and `set_attachment_branch` reject branch names that git would read as flags, such as `-x` or `--force`, and `add_attachment` now validates `pushBranch` the same way as `branch`.

### Fixed

- A hand-edited or truncated `config.json` that fails to parse no longer gets overwritten by the next policy or attachment write. Reads still fall back to defaults; writes refuse with the parse error until the file is fixed, and config writes are atomic.
- One malformed note in an attached vault no longer breaks `list` or drops the whole attachment from `recall`; the note is skipped like in the main vault.
- Empty environment variables such as `OLLAMA_URL=""` or `EMBED_MODEL=""`, common when MCP clients template unset values, now count as unset instead of crashing startup or selecting an empty model.
- Document-source attachments index files whose names contain non-ASCII characters; git's quoted path output previously made them disappear silently.
- Loading a read-only attachment no longer creates folders or edits the tracked `.gitignore` inside the attached repository; its cache paths are excluded through the repository's local git exclude file instead.
- A writable attachment with a `pushBranch` that differs from the checked-out branch now pushes instead of failing with a refspec error.
- Semantic patches with a `section` selector are rejected unless the operation is `replaceSection`, instead of silently acting on the heading alone. Headings containing inline code or emphasis can now be selected by their plain text.
- Inserting a list item next to an existing list through a semantic patch merges it into that list. Previously the note re-parsed as one loose list and every later update spread the items with blank lines.

## [0.47.1] - 2026-09-28

### Fixed

- Broad questions such as "how does recall ranking work" no longer get reshuffled by the 0.47.0 full-text channel. It now only ranks notes containing nearly all of the query's distinctive words, so quoted wording deep in a note still surfaces while broad questions return the same results as before 0.47.0.

## [0.47.0] - 2026-09-28

### Changed

- `recall` now finds notes by wording deep in their body, not only in the title, summary and headings. Notes containing most of the query's words anywhere get an extra fusion rank, shown as the `full-text` channel with `fullTextRank` in `evidence: "compact"`. Existing projections rebuild once on first recall; embeddings are untouched.

## [0.46.0] - 2026-09-27

### Added

- The server now sends MCP `instructions` with a short usage protocol (always pass `cwd`, `recall` before `remember`, `get` for full content, `relate` after `remember`). Clients that support instructions give it to the model automatically, so agents follow the workflow without pasting AGENT.md.
- `MNEMONIC_TOOLSET=core` exposes only the nine everyday memory tools. This cuts the tool definitions every session loads roughly in half, which helps smaller models choose the right tool. The default stays `full`.

### Changed

- `recall` now shows each note's summary and the passage that best matches the query instead of the full body, and lists the ids to pass to `get` for full content. On a real project vault this cut recall output by about three quarters. Pass `detail: "full"` for the previous behavior.
- `recall` prints a hint when every match is weak and nothing matched lexically, and rounds scores in structured output.
- `list` returns 50 notes per page by default, with `total` and a `nextCursor` for the next page. Previously it returned every visible note at once, which on a few hundred notes ran past 170 KB. Pass `limit` (up to 200) to change the page size. `count` now reports the notes on the current page; use `total` for all matches.

### Fixed

- `recall` now finds exact identifiers such as function names, constants and config keys that only appear deep in a note body, and matches `OUTBOX_POLL_INTERVAL_MS` and `outboxPollIntervalMs` style spellings of the same name. When a query contains such an identifier, notes that contain it exactly get an extra, equally weighted rank in fusion, so they rank above notes that only share its word parts. Existing notes pick this up automatically the next time they are recalled.
- `remember` no longer reports a schema error after saving a note in a project with a saved memory policy. Clients rejected the response even though the note was written and committed, which led agents to retry and create duplicates.

## [0.45.1] - 2026-09-16

### Fixed

- The Homebrew formula for 0.45.1 recorded the checksum of an empty file, so `brew install mnemonic-mcp` failed verification. The formula now carries the correct tarball checksum; the published npm tarball was always valid.

### Changed

- Re-syncing a document source with many files is faster: file contents are now read from git with the same bounded concurrency used for embedding work instead of one at a time.

## [0.45.0] - 2026-09-03

### Added

- Policy-conflict guard on `remember`: an explicitly passed `scope` that contradicts the project's saved `defaultScope` policy no longer silently overrides it. Nothing is written; clients with elicitation support get a user confirmation prompt ("follow the saved policy" vs "keep the explicit value"), legacy clients get an actionable error. Pass the new `scopePolicyOverride: true` only when the user explicitly requested the deviation. An `ask` policy conflicts with any explicit `scope`, since the user asked to choose every time.
- `remember` results now record the governing routing: `[policy=global]` in the result text (or `[policy=global→project, override]` after a confirmed deviation) and a `policyScope` field in structured output, so agents and users can see which rule applied.
- `move_memory` accepts `scope` (`global`/`project`) as an alias for `target`, and `target` itself accepts both vocabularies (`main-vault`/`project-vault` and `global`/`project`), aligning it with `remember`'s parameter names and values.

## [0.44.1] - 2026-08-31

### Fixed

- `relate` no longer writes a same-type backlink for directional relationship types. Previously `relate(..., type: "supersedes")` with the default `bidirectional: true` wrote `supersedes` on both notes, creating a mutual pair where each note claimed to supersede the other — and `prune-superseded` then deleted both notes, including the canonical survivor. Directional types (`explains`, `example-of`, `derives-from`, `follows`) are now stored forward-only on the source note, and `supersedes` is stored on the superseded note: `relate(fromId, toId, "supersedes")` marks `toId` as superseded by `fromId`, matching what `execute-merge` writes and what `prune-superseded` / recall evidence / maintenance warnings read. The `bidirectional` flag now only applies to the symmetric `related-to` type.
- `relate` refuses to create self-relations, mutual supersedes pairs (the reverse edge already exists), or a second superseder on the same note. Existing edges are matched by id + type + vault path instead of id alone.
- `unrelate` removes the relationship from whichever note carries it. Passive `supersedes` edges live on the superseded note, so `unrelate(..., bidirectional: false)` previously missed them and left a stale edge behind.
- `prune-superseded` validates the supersession lineage before deleting anything: mutual pairs, self-loops, longer cycles, ambiguous multiple-target carriers, and carriers whose superseder is out of scope are skipped with a warning instead of deleted, preventing silent knowledge loss on legacy data. Relationship cleanup now only strips references to notes that were actually pruned, and protected-branch pre-checks cover every vault that will be mutated (including relationship-cleanup targets).
- Consolidation evidence and high-priority anchor selection now read `supersedes` edges under the same passive convention as the rest of the codebase: `supersededBy` is derived from the carrier's own edge, and superseded notes are excluded from anchors.
- Drop duplicated protected-branch pre-check in executeMerge - A contribution from @claudedowling

### Changed

- `recall` is significantly faster on large result sets: query-token document frequencies for coverage scoring are now computed once per rerank instead of re-tokenising the entire candidate corpus for every candidate, reducing the dominant reranking cost from quadratic to linear (19.5s of a 22.5s recall on a 1026-note vault down to 0.15s) - A contribution from @claudedowling

### Removed

- The orphaned lexical-rescue scoring path: `enrichRescueCandidateScores` (unwired since the bounded-RRF hybrid recall change folded lexical coverage into the always-on TF-IDF channel score) and its zero-caller wrapper `collectLexicalRescueCandidates`, deferred as dead code in 0.44.0. No behavior change; their keys-by-raw-id rescue set also removes a benign cross-vault rescoring quirk that no longer has any code path.

## [0.44.0] - 2026-08-30

### Added

- Derived default scope for `recall`: when `scope` is omitted and `cwd` detects a project, weakly-matching unassociated global notes are gated out of the semantic channel unless they are curated (`alwaysLoad`), strongly matching, or arrive via the lexical (exact wording) or graph channels. Suppression counts and widening are reported in text and as structured output (`suppressedGlobalCount`, `widenedScope`), and recall widens to the full pool when nothing was admitted. Gating never applies to explicit scopes or when `cwd` is absent.

### Changed

- Read tools that accept `cwd` (`recall`, `list`, `recent_memories`, `memory_graph`) now append a hint when `cwd` is omitted so callers know only global memories were searched; `get`, `update`, `forget`, and `where_is_memory` mention it when an id cannot be found without `cwd`.
- `recall` with explicit `scope: "global"` is now location-based across all retrieval channels: the lexical and graph channels include project-tagged notes stored in the main vault, matching the semantic channel and the "repo you don't own" contract.

## [0.43.0] - 2026-08-29

### Added

- `EMBED_MAX_CHUNK_CHARS` environment variable for configuring the maximum size of document-source chunks (default 4000, range 200–100000); non-default values re-chunk attachments on the next sync.

### Changed

- Oversized introductions before the first heading in document sources are now split against the chunk ceiling instead of being emitted as a single chunk; the chunker version bumps to `3` (or `3:<chars>` with a custom `EMBED_MAX_CHUNK_CHARS`), so document-source attachments re-chunk once on the next sync.

## [0.42.2] - 2026-08-05

### Fixed

- Path normalization fixes for Windows: `collapseHomePath` now handles forward-slash inputs when the platform separator is a backslash, and `findGitRoot` resolves git roots to canonical form so 8.3 short names don't cause path mismatches.

### Changed

- CI now runs tests on Windows in addition to Linux.

## [0.42.1] - 2026-08-03

### Changed

- Document-source chunk embeddings in the main-vault fallback path no longer include a `<projectId>` directory segment. The path is now `doc-source/<attachmentId>/` in all cases — the attachmentId UUID is globally unique, so the project namespace was redundant and added unnecessary path depth. **Breaking:** existing embeddings at the old `doc-source/<projectId>/<attachmentId>/` path are orphaned; run `sync` to re-index at the new flat path.

## [0.42.0] - 2026-08-03

### Added

- Document-source chunks are now available in recall after an MCP server restart without manually running `sync` first. A small manifest persisted during sync lets the generation be lazily rebuilt from git on the first recall or `get` that needs it — all local I/O, no network fetch.
- `relate` and `unrelate` now accept an optional `allowProtectedBranch` parameter, matching `remember`, `update`, and `forget`. This enables cross-vault relationships for clients that don't implement MCP elicitation handling.

### Changed

- Document-source attachments now store chunk embeddings in the main vault when the project has no `.mnemonic/` directory, so projects with global storage policy get full semantic retrieval instead of falling back to lexical-only. Previously, embeddings were silently skipped when the project vault didn't exist.
- Removing or disabling a document-source attachment now immediately clears its in-memory index, so recall no longer returns stale chunks from a detached or disabled source.

### Fixed

- `get` no longer fails with a structured-content schema error when fetching a memory that has a relationship to a memory stored in a different vault. Those relationships carry an internal cross-vault location that is now kept out of the typed response, so fetching them returns results instead of an MCP validation error.

## [0.41.0] - 2026-08-02

### Changed

- Recall now scores semantic candidates from note metadata plus each note's persisted projection signals instead of reading every candidate's full body before ranking. Steady-state recalls (projections current) no longer hydrate qualifying candidates; only genuinely stale or missing projections, and the final selected results, trigger a full-body read. Graph-spread candidates are also resolved and filtered on metadata only (vault resolution and visibility/temporal checks read frontmatter, not bodies), deferring full hydration to the final selected results.
- Recall no longer scores a semantic candidate with empty signals when its projection is unavailable (note unreadable or missing). Such candidates are now skipped so they cannot displace a readable note and then disappear during rendering.
- A relationship-only update no longer causes repeated body reads on recall. When a note's content is unchanged but its timestamp advanced, the stored projection is persisted with the new timestamp, so later metadata-only recalls reuse it instead of re-reading the body. Stale cached projections are also written back to the session cache.
- `setSessionCachedEmbeddings` no longer creates a partial vault cache (empty note collections) when no complete cache exists; it is a no-op so normal cache construction builds the full snapshot. Rebuilt and merged embeddings are sorted by id so score-tie ranking stays deterministic regardless of worker completion order.
- Document-source chunk embedding cache files are now named by an xxh128 digest of the chunk id (a fixed 32-character name) instead of a slugified path. Slug names were unbounded, so a document in a deeply nested path with long heading ancestry could exceed the 255-character single-filename limit shared by macOS, Windows, and Linux — a problem unique to document sources, since note embeddings are keyed by short ids. The per-chunk content hash (used to reuse embeddings across syncs) also switched from SHA-256 to xxh128, unifying both sites under one deliberate non-cryptographic hash. The first `sync` after upgrade rebuilds and re-embeds affected attachments once (the cache-reuse check changes), then removes the old cache files automatically.
- Re-syncing a large unchanged document-source attachment is faster: cached chunk embeddings are now read concurrently instead of one at a time, reducing serialized disk I/O without changing results.

## [0.40.0] - 2026-08-01

### Added

- Document-source chunks are now retrieved by meaning as well as keyword matching, so a section answers your question even when it uses different words. Chunks appear inline in recall results, ranked just below your memories by default.
- Document-source chunk embeddings persist locally and are reused across syncs, so re-syncing an unchanged attachment skips re-embedding and finishes fast.
- Document-source attachment content is sent to the configured embedding provider to build chunk vectors; use a local provider (or don't attach) for restricted content.

### Fixed

- Document-source chunk heading ancestry now retains text from `inlineCode`, `strong`, `emphasis`, `link`, and `footnoteReference` nodes. Previously `getHeadingText` only kept plain `text` children, so headings like `### \`MarkAsCompleted()\`` were stored empty or garbled (e.g. `" and "`, `": Polling-Based Completion"`), corrupting both display and chunk IDs. `markdownChunker.chunkerVersion` bumped `"1"` → `"2"`.
- `sync` now re-indexes a document-source attachment when the extractor/chunker version or embedding-compatibility identity changes, even if the pinned commit is unchanged. Previously the reuse check compared only `indexedCommit`, so a chunker fix would not take effect for already-attached repos until the source commit changed.
- Document-source chunk scoring now includes heading ancestry and source path alongside content (weighted 0.5 / 0.35 / 0.15), so navigation-style queries matching headings or paths surface relevant chunks instead of relying on body prose alone.
- `get` no longer fails with a structured-content schema error when fetching a plain memory by id. The ordered `items` note branch now admits `alwaysLoad` and `relatedTo`, matching the `notes` array and what the handler emits.

## [0.39.1] - 2026-08-01

### Fixed

- `recall` now returns highly relevant document chunks even when earlier chunks in the same document have weaker lexical matches.

## [0.39.0] - 2026-08-01

### Added

- Protected-branch commits now ask for one-time confirmation through the client UI on supported clients (`remember`, `update`, `forget`, `relate`, `unrelate`, `consolidate`, `move_memory`); other clients keep the previous error message.
- `remember` asks through the client UI where to store a memory (project vs global) when no scope is configured.
- `remember` can store memories in writable attached vaults, asking which vault to use when several write targets exist.

### Changed

- Migrated to `@modelcontextprotocol/server` v2.0.0 (MCP 2026-07-28 spec). The server now uses `serveStdio()` for era-negotiating stdio transport.
- Removed the `tools/list` JSON Schema 2020-12 override — v2 SDK defaults to 2020-12 natively.
- `tools/list` responses now carry cache hints (1-hour TTL) to reduce redundant re-fetches.

## [0.38.0] - 2026-07-28

### Added

- Document-source attachments: link external repositories as read-only document retrieval sources. Markdown files in the attached repo are indexed during sync and their content becomes searchable through recall.
- `add_attachment` now accepts `kind: "document-source"` with `root`, `include`, `exclude`, and `acceptedMediaTypes` parameters for scoped document retrieval.
- `recall` returns `documentChunks` results alongside memory results for project and all scope queries.
- `get` resolves `doc:` and `chunk:` retrieval handles for exact document content from indexed sources.
- All mutation tools reject document-source entities with a clear read-only error.
- `sync` indexes document-source attachments from a pinned git revision, building a coherent generation of documents and chunks.
- Config schema bumped to 1.4 with migration for persistent attachment IDs.

### Changed

- `attachmentId` is now the primary attachment identifier; `projectSlug` is deprecated in favor of `attachmentId` for attachment management tools.

## [0.37.1] - 2026-07-25

### Fixed

- JSON Schema 2020-12 migration now uses a runtime override instead of `patch-package`, so the correct dialect is emitted even when `npm install` runs with `--ignore-scripts` (e.g. Homebrew).

## [0.37.0] - 2026-07-25

### Changed

- MCP tool schemas now declare JSON Schema 2020-12 (`https://json-schema.org/draft/2020-12/schema`) instead of draft-07, aligning with the dialect used by OpenAPI 3.1, Pydantic 2, and modern MCP SDKs.

## [0.36.1] - 2026-07-20

### Fixed

- Docker builds no longer run repository-only git-hook setup during dependency installation.

## [0.36.0] - 2026-07-20

### Changed

- `recall` now does a better job finding exact names, identifiers, and phrases—even when they are not semantically similar—while continuing to prioritize conceptually relevant and connected memories. Results are more stable across project and global memories, and optional compact evidence can explain why a result ranked highly.

## [0.35.1] - 2026-06-01

### Fixed

- Fixed the docker container build.

## [0.35.0] - 2026-06-01

### Changed

- RPIR workflow skill: added Common Failure Modes section, strengthened all stage checklists (distill triggers, executable plan definition, scope-change gates, deviation recording, visible outcome headers, constraint-citation requirements), and integrated review principles from autoreview practice. Adversarial posture, regression provenance, and commitment discipline are now explicit.

## [0.34.0] - 2026-05-25

### Changed

- `recall` ranking now treats graph spreading activation as an independent RRF channel (`graph-rank`) instead of mutating semantic scores, applies a 100-result rank window per channel, and keeps canonical explanation scoring bounded when rank channels are missing.

## [0.33.1] - 2026-05-25

### Added

- `update` `semanticPatch` now supports `{ selector: { section: "..." }, operation: { op: "replaceSection", value: "..." } }` for replacing an entire Markdown section, including nested content up to the next same-or-higher-level heading.

### Fixed

- Semantic patch no longer escapes GFM task list checkboxes (`- [ ]` / `- [x]`) as `\[ ]` / `\[x]` during round-trip serialization.
- Heading-level `semanticPatch` `replace` now rejects replacements that look like whole-section replacements, preventing duplicated section bodies and directing callers to `replaceSection`.

## [0.33.0] - 2026-05-25

### Added

- **Multi-repository attachment support**: Link external repositories as read-only knowledge sources. Attached notes appear in recall, summaries, list, get, memory_graph, and relationship previews. `scope: "project"` includes attached notes; `storedIn: "attached"` filters to them.
  - `add_attachment`, `remove_attachment`, `list_attachments`, `set_attachment_enabled`, `set_attachment_branch`
  - Attached notes receive a moderate recall boost (less than project-local, more than global). `project_memory_summary` shows attached vault count.
  - Breaking: `Vault.isProject` replaced by `Vault.provenance` (`"main" | "project-local" | "project-attached"`), `StorageScope` now includes `"attached"`, config schema bumped to 1.2.
  - **Attachment auto-sync**: Attached vault branches are now fetched automatically when the consuming project switches branches. Stale embeddings are removed after branch tip changes.
  - **Path portability**: `add_attachment` `localPath` now supports `~` expansion. Config stores portable `~`-prefixed paths; all tools resolve `~` at runtime via `expandHomePath`.
  - **Embedding reconciliation**: `sync` and auto-sync now remove stale embeddings when attached vault branch tips change.
  - **Phase 3 — Writable attached vaults**: Attachments can be marked `writable: true` on `add_attachment`, enabling mutating tools on attached vault notes; writes commit and push to the attachment's `pushBranch` (falls back to `branch`). Config schema bumped to 1.3.
  - **Phase 3 — Cross-vault relationships**: Notes in different vaults can now be related; the `Relationship` type includes a `vaultPath` field for cross-vault traversal.
- Devcontainer configuration for Node 24 development with Ollama and the `nomic-embed-text-v2-moe` embedding model pre-installed ([@boblangley](https://github.com/boblangley)).
- CI `check-toolchain-sync` job that validates the Node version in the devcontainer matches CI workflows ([@boblangley](https://github.com/boblangley)).

## [0.32.0] - 2026-05-21

### Added

- Embeddings can now use Ollama, OpenAI-compatible endpoints, native OpenAI, or Gemini through environment configuration while keeping API keys out of vault files and git.

### Changed

- Embedding records now store non-secret compatibility metadata and skip incompatible vector spaces until local embeddings are rebuilt by calling the `sync` MCP tool with `force: true`.
- Embedding failures during `sync` and backfill now surface the actual error reason (e.g. quota exceeded, network error) in both text output and structured content instead of only the note ID.

## [0.31.0] - 2026-05-13

### Added

- `project_memory_summary` now surfaces advisory `maintenanceWarnings` when projects have stale temporary notes, superseded cleanup candidates, or weak orientation anchors, with actionable next-step suggestions and matching text output.
- `consolidate` now returns per-pair `classification` (lineage, duplicate-pressure, unique-evidence-risk, supersession-pressure) and project-level `maintenanceWarnings` in structured output and text rendering.
- Advisory decay evidence model with role/lifecycle-aware half-life defaults, used internally for maintenance hint computation.

### Fixed

- `remember` and `update` now preserve both text and structured outputs on markdown lint failures by returning schema-valid `lint_error` structured content instead of triggering MCP output validation errors.

## [0.30.2] - 2026-05-11

### Changed

- Reduced MCP tool description context footprint by ~870 tokens (~22%) by replacing verbose Returns/Side effects prose with terse field lists and `[mutating: ...]` tags. All routing guards, prerequisite guards, diagnostic field names, and Typical next step guidance are preserved.

## [0.30.1] - 2026-05-11

### Fixed

- Running an unrecognized CLI command (e.g. `mnemonic sync`) now prints a clear error instead of silently starting the MCP server and hanging. The error lists available CLI commands and explains that tools like `sync` require an MCP client session.
- `mnemonic --help` now shows available CLI commands, MCP-only tools, and usage examples.

### Changed

- README and homepage: the `import-claude-memory` follow-up step now references the `sync` MCP tool instead of suggesting `mnemonic sync` as a CLI command.

## [0.30.0] - 2026-05-10

### Changed

- Switch docker image from Alpine to Debian due to intermittent failures with musl

## [0.29.0] - 2026-05-09

### Added

- `recall` results now include `recallScopeNoteCount`, `diversity` (theme count, role/lifecycle mix), and `retrievalCoverage` (fraction of high-priority anchors covered) in structured output.
- Recall automatically expands its default result limit for small vaults (25 notes or fewer), providing full-context retrieval without requiring the caller to tune the limit parameter.
- `recall` results now include per-result `signalStrength` — a composite quality signal (0.00-0.50) from role, centrality, lifecycle, and recency — alongside confidence tiers now derived from this richer dimensional score rather than a single coarse heuristic.

### Changed

- `mnemonic-rpi-workflow` skill: Review phase now always requires a fresh-context subagent with adversarial posture — constraint violation hunting, deliverable completeness check, and fresh verification. Removes same-context self-review option. Review handoff template includes constraint checklist and 6-point adversarial mandate.

## [0.28.0] - 2026-05-03

### Changed

- Recall and note handling pipelines are now protected against undefined-index crashes through stricter TypeScript compilation with exhaustive switch guards on union types.
- Branded types now validate note IDs, project IDs, embedding model IDs, and ISO dates at trust boundaries, replacing unsafe type casts with validation and narrowing.
- Union type literals are now single-source const arrays with derived Zod enums, ensuring runtime values and schema definitions stay synchronized.
- The monolithic `index.ts` has been split into dedicated modules for tools, helpers, CLI commands, and server context. No functional changes — pure structural refactoring that improves maintainability and testability.
- Project config lookups are now cached in memory, eliminating redundant file reads on repeated policy and identity queries.
- The markdown AST processor is now reused across note parsing calls, improving throughput on repeated operations.

### Fixed

- Note IDs and remote names are now regex-validated at the MCP boundary, preventing path traversal from malformed identifiers.
- `OLLAMA_URL` is now validated against SSRF patterns before use.
- Branch pattern matching now uses safe regex construction, preventing ReDoS from crafted branch names.
- JSON.parse results at trust boundaries (embeddings, projections, frontmatter relationships) are now validated through Zod schemas, preventing corrupted local data from silently propagating.
- Title and content inputs now have defense-in-depth size limits (500 and 100,000 characters respectively).

## [0.27.2] - 2026-05-01

### Fixed

- `remember` and `update(content)` now return structured error responses with actionable retry guidance when markdown lint fails, instead of propagating raw errors that LLMs sometimes ignore.
- `remember` and `update` `content` parameter descriptions include proactive lint guidance (auto-fixable vs. unfixable issues, common MD040 fenced-code-language gotcha).

### Changed

- `semanticPatch` schema example and guidance now use `insertAfter` instead of the rejected `appendChild`/`replaceChildren` on `heading` selectors.
- `semanticPatch` workflow hint corrected: recommends `insertAfter` for adding content under headings instead of `appendChild`, which the code rejects.
- `semanticPatch` parameter now auto-parses string-wrapped JSON arrays, recovering gracefully when LLMs serialize the array as a string instead of a proper JSON array.

## [0.27.1] - 2026-04-28

### Changed

- `mnemonic-rpi-workflow` skill: Review phase now retrieves research and plan context before evaluating implementation, with comparison guardrails against original requirements and deliverables. Plan phase includes a self-check after drafting to catch placeholders and coverage gaps. Review evidence must be gathered fresh rather than reused from implementation. Added review handoff variant for subagent-driven review with full artifact chain.

## [0.27.0] - 2026-04-28

### Added

- `recall` supports optional `evidence: "compact"` for per-result retrieval rationale (channels, rank band, freshness, supersession signals).
- Consolidation strategies support optional `evidence: true` for per-note merge evidence, warnings, and risk classification.

### Changed

- Consolidation evidence defaults on for safety — `detect-duplicates`, `suggest-merges`, `dry-run`, and `execute-merge` surface trust signals by default.
- Warnings identify which note they apply to; risk reflects each note's own signals rather than group heuristics.

## [0.26.2] - 2026-04-26

### Fixed

- `update` skips write/commit/embed when no fields actually changed.
- `update` `fieldsModified` tracks actual value differences, not parameter presence.
- Metadata-only updates no longer trigger re-embedding.

## [0.26.1] - 2026-04-26

### Changed

- Improved `heading` selector error message to suggest `headingStartsWith` for prefix matching when exact headings are uncertain.
- `mnemonic-rpi-workflow` skill: added explicit handoff checkpoints between Research→Plan and Plan→Implement to prevent proceeding without user confirmation at natural workflow boundaries.

## [0.26.0] - 2026-04-25

### Added

- Temporal recency boost: `recall` detects temporal intent in queries and applies an additive score nudge to newer notes for time-oriented searches.
- Confidence-gated temporal filtering: explicit time windows in queries trigger strict date filtering when confidence is high.

### Changed

- Project scope boost reduced from 0.15 to 0.03 so it acts as a tiebreaker rather than dominating fused rankings.

### Fixed

- Graph-discovered candidates from relationship spreading now receive correct semantic ranks in the fused pipeline.
- Temporal filtering no longer silently drops notes with invalid dates.

## [0.25.5] - 2026-04-25

### Changed

- `mnemonic-rpi-workflow` skill revised for conciseness (112 lines, down from 149): removed redundant "When to Use" section, consolidated relationship guidance, tightened commit discipline into a script-like sequence, and moved closeout templates to a separate `closeout-templates.md` for progressive disclosure.
- Skill now requires verification evidence in review notes and includes dirty worktree safety rules, closeout templates (decision + summary), and explicit commit-class separation.

## [0.25.4] - 2026-04-25

### Changed

- `semanticPatch` parameter description and `mnemonic-workflow-hint` prompt now include a concise callout that `replaceChildren` on a `heading` selector targets the heading itself, not the body below it, with guidance to use `appendChild` or `replace` instead. This addresses a common structural misunderstanding when patching note sections via heading selectors.

## [0.25.3] - 2026-04-25

### Fixed

- `appendChild`, `prependChild`, and `replaceChildren` on heading selectors now reject with a clear error instead of corrupting note structure. Previously headings were incorrectly treated as container nodes, causing malformed output.

## [0.25.2] - 2026-04-24

### Changed

- `semanticPatch` parameter description now includes the full selector/operation type union and a 3-patch working example, so LLMs can construct correct JSON shapes without guessing at the nesting structure.
- `mnemonic-workflow-hint` prompt now includes a `semanticPatch format` section with explicit nesting examples and a callout for the common `{op, value}` flattening mistake.
- Selector-not-found errors now include a format reminder showing the correct selector shape using the first available heading.

## [0.25.1] - 2026-04-24

### Changed

- `semanticPatch` no longer rejects content with markdown lint issues — the patch succeeds and warnings are surfaced in the response instead, so the LLM can continue without retrying from scratch. Previously any lint issue forced a hard failure.
- Structural errors (bad selector, invalid operation) and content lint errors are now distinguished from patch lint warnings with separate guidance, so the LLM gets the right fix direction for each failure mode.

## [0.25.0] - 2026-04-24

### Added

- `recall` now supports `mode: "workflow"` for RPIR-oriented chain retrieval while keeping compatibility with existing note graphs.
- Relationship types now include `derives-from` and `follows` so workflows can express directional sequencing and derivation explicitly.
- The npm package now ships bundled skills and includes a `mnemonic-install-skills` command to install or update local skill directories for Claude, OpenCode, and custom targets.

### Changed

- RPIR workflow guidance now uses `mnemonic-rpi-workflow` as the prompt name.
- The RPIR skill is now published under `skills/mnemonic-rpi-workflow`.

## [0.24.0] - 2026-04-24

### Added

- `update` now supports `semanticPatch` for token-efficient targeted edits (insert, replace, append, remove content under specific headings) without round-tripping the full note body.

## [0.23.0] - 2026-04-17

### Added

- Lexical rescue now ranks candidates by TF-IDF similarity, improving recall for identifier-heavy and jargon queries without affecting semantic ranking.
- Recall now boosts notes that explain key decisions and concepts when you ask "why"-style questions, using structural signals like role, connections, and format rather than keyword matching.
- `run-dogfood-packs.mjs --isolated` copies notes into a temporary workspace for reproducible validation runs without polluting the live vault.
- Rescue candidates no longer appear when `minSimilarity` is set above the default, so explicit quality filters are respected.

### Changed

- Decision and overview notes now surface more reliably for questions like "why are embeddings gitignored" instead of being outranked by incidental mentions.
- Lexical rescue now correctly activates when no semantic results are found at all.

## [0.22.0] - 2026-04-13

### Added

- Session-aware relationship carry-forward: when a new memory clearly continues durable context inspected earlier in the same MCP session, `remember` and `update` can now attach bounded `related-to` links automatically without relying on repo-specific rules or English-only cues.

### Changed

- Active session cache now preserves recently inspected note context across unrelated mutations, so follow-up writes can still reuse durable session context after intermediate note changes.
- Hybrid recall reranking now adds rare-token coverage and contiguous significant-token phrase signals on top of the existing semantic-plus-lexical scoring, improving generic rationale-style query handling without changing storage or requiring project-specific heuristics.

## [0.21.0] - 2026-04-05

### Added

- `recall` and `recent_memories` now accept an optional `lifecycle` filter, making it easier to resume active work from temporary notes after project orientation.

### Changed

- `mnemonic-workflow-hint`, `AGENT.md`, `README.md`, and the mirrored website guidance now describe working-state continuity as a summary-first workflow: start with `project_memory_summary`, then recover temporary notes if needed.
- Structured MCP results now use a consistent `project: { id, name }` shape across the affected tool responses instead of mixing object and `project`/`projectName` string pairs.
- `get` structured output now includes persisted `alwaysLoad` metadata, making the typed note view a more complete representation of stored note state.

### Fixed

- Working-state continuity guidance no longer tells agents to preserve temporary checkpoints by default when consolidating completed work.
- Same-repo git mutations inside mnemonic are now serialized, reducing transient `.git/index.lock` failures during concurrent mutating operations while keeping bounded retry fallback for external contention.

## [0.20.0] - 2026-04-04

### Added

- Hybrid recall: semantic search is now enhanced with lightweight lexical reranking over note projections. When semantic results are weak, a bounded lexical rescue path scans projections for additional candidates, improving exact-match and partial-query recall without changing the storage model or adding new infrastructure.

### Changed

- `recall` results now include a `lexicalScore` field in structured output when computed, showing the lexical overlap contribution alongside the semantic score.

## [0.19.5] - 2026-04-04

### Fixed

- `discover_tags` now returns schema-compliant structured output in both suggest and browse modes. Previously, internal ranking fields leaked into tag items, causing MCP callers to fail with `-32602` schema validation errors.
- `discover_tags` exact context matching now respects tag boundaries, so short tags like `io` no longer get boosted from substring hits inside larger words such as `mnemonic`.

## [0.19.4] - 2026-04-02

### Changed

- `move_memory` tool description now suggests using `relate` after moving a note into a vault where related memories may exist, matching the proactive workflow hint already present in `remember`.

## [0.19.3] - 2026-03-29

### Fixed

- `alwaysLoad` parameter is now properly handled in `remember` and `update` tools. Previously, the parameter was accepted by the tool schemas but not persisted to note frontmatter, causing session anchors to silently fail.

## [0.19.2] - 2026-03-28

### Fixed

- `changeDescription` and `changeCategory` in non-verbose temporal recall now classify correctly using commit stats. Previously, stats were only threaded into the classification pipeline in verbose mode, causing all non-verbose multi-commit notes to fall back to `"unknown"` / `"Updated the note."`. Stats are now always used internally; the `verbose` flag only controls what is exposed in the output.

## [0.19.1] - 2026-03-28

### Fixed

- Thin dynamic theme buckets (fewer than 2 notes) are now collapsed into "other" in `project_memory_summary`, reducing theme noise without affecting fixed themes.
- `suggestedNext` in `project_memory_summary` now prefers theme-diverse anchors, avoiding suggestions that repeat the primary entry's theme.
- `changeDescription` for `unknown`-category history entries now uses stats to produce "Substantially updated the note." or "Minor update to the note." instead of always "Updated the note."
- `summarizeHistory` now produces more informative summaries for `unknown`-dominant multi-commit notes, using total additions and substantial-update count as signals.
- `isProjectionStale` now skips re-embedding when `updatedAt` differs but projected content is unchanged, avoiding unnecessary re-embeds for relationship-only note changes.

## [0.19.0] - 2026-03-28

### Added

- Role and importance inference (`src/role-suggestions.ts`): notes are automatically assigned a suggested `role` and `importance` from structural signals; inference is language-independent and never overwrites explicit frontmatter.
- `alwaysLoad: true` in note frontmatter marks a note as an explicit session anchor with highest recall and relationship-expansion priority.
- `recall` and relationship expansion now factor in effective role and importance, so summary and decision notes surface higher without manual tagging.
- Temporal recall history entries now include a `changeDescription` and notes include a `historySummary` capturing the overall evolution pattern; classification uses structural signals only and degrades gracefully when stats are unavailable.

### Changed

- The workflow hint and user-facing docs now state that roles are optional prioritization hints, inferred roles stay internal-only, lifecycle remains the durability control, and default prioritization is language-independent.

## [0.18.0] - 2026-03-27

### Added

- Theme graduation from "other": keywords appearing across multiple notes become named themes automatically.
- Keyword extraction with synonym normalization for theme classification.
- `analyzeThemeQuality()` utility for checking theme distribution metrics.

### Changed

- All 23 MCP tools now include complete SDK tool hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`). Previously, read-only tools were missing `destructiveHint: false`.
- Mutating tool retry results now return explicit recovery guidance instead of vague `Retry: safe` text, including recovery kind and no-inference instructions for partial-persistence failures.
- Recovery precedence is now encoded in retry metadata: deterministic tool reconciliation is preferred where available, and same-vault retries must be replayed serially.
- Retry metadata now uses `attemptedCommit.subject` instead of `attemptedCommit.message`.
- `classifyTheme` now uses keyword-based graduation in addition to tag matching.
- `project_memory_summary` includes both fixed themes and dynamically promoted keywords.

## [0.17.0] - 2026-03-25

### Added

- Active session project cache (`src/cache.ts`): notes and embeddings are cached in memory after the first access within an MCP session, so repeated calls to `recall`, `get`, and `project_memory_summary` skip redundant storage reads.
- The cache is invalidated automatically on every write-path tool (`remember`, `update`, `forget`, `relate`, `unrelate`, `move_memory`, `consolidate`, `sync`) and on branch switch.

## [0.16.0] - 2026-03-24

### Added

- Bounded 1-hop relationship expansion layer (`src/relationships.ts`): `recall`, `project_memory_summary`, and `get` now surface direct related notes as compact previews, scored by same-project priority, anchor status, recency, and confidence.
- `recall` automatically attaches relationship previews to top results (top 1 by default, top 3 when result count is small). Previews appear in both text and structured output.
- `project_memory_summary` orientation entries (`primaryEntry` and `suggestedNext`) include bounded relationship previews, including the fallback primaryEntry when no anchor notes exist.
- `get` accepts an optional `includeRelationships` parameter; when true, each returned note includes a bounded 1-hop relationship preview in both text and structured output.

### Changed

- `RecallResult.results` entries now include an optional `relationships` field (`RelationshipPreview`).
- `GetResult.notes` entries now include an optional `relationships` field (`RelationshipPreview`).
- `OrientationNote` now includes an optional `relationships` field (`RelationshipPreview`).
- `discover_tags` now defaults to note-oriented tag suggestions using title/content/query context, returning bounded `recommendedTags`; broader inventory output is now explicit via `mode: "browse"`.

## [0.15.0] - 2026-03-23

### Added

- Projection layer: compact, deterministic derived representations of notes used as embedding input instead of raw title+content. Projections extract title, lifecycle, tags, summary, and headings (h1–h3) into a structured format capped at 1200 characters, improving embedding quality by removing prose noise and markdown formatting.
- `project_memory_summary` now uses projection summaries for related global note previews when available, falling back to content extraction. Previews are capped at 100 characters for consistent output.

### Changed

- All embedding operations (`remember`, `update`, `embedMissingNotes`, `consolidate`) now use `embedTextForNote()` which builds projections on demand and falls back to raw title+content if projection fails. Embeddings are never blocked by projection errors.
- Projections are stored in `vaultPath/projections/` as JSON files alongside embeddings, gitignored and never synced. Each projection includes `noteId`, `title`, `summary`, `headings`, `tags`, `lifecycle`, `updatedAt` (staleness anchor), `projectionText` (what's embedded), and `generatedAt`.
- Staleness detection is timestamp-based: a projection is stale when `projection.updatedAt !== note.updatedAt`. No hashing required.

## [0.14.0] - 2026-03-22

### Added

- `recall` now supports opt-in temporal history via `mode: "temporal"`, preserving semantic-first selection while enriching top matches with compact git-backed history entries.
- `project_memory_summary` returns themed note categories, anchor notes, and an orientation layer for fast session-start navigation.
- `recall` results now include optional `provenance` (git-backed commit metadata) and `confidence` metadata.

### Changed

- `ProjectSummaryResult.themes` changed from `Record<string, number>` to `Record<string, ThemeSection>` with `count` and `examples` fields.
- `ProjectSummaryResult` now includes required `orientation` field with `primaryEntry`, `suggestedNext`, and optional `warnings`.
- `RecallResult.results` now accepts optional `history` entries for temporal recall, with optional `stats` in verbose mode.
- `OrientationNote` now includes optional `provenance` and `confidence` fields.

## [0.13.1] - 2026-03-20

### Fixed

- `relate` and `unrelate` now reconcile pending git changes when relationships already exist in note content. Previously, if git operations failed (e.g., transient `.git/index.lock` errors) after note mutations succeeded, retries returned "relationship already exists" without committing the staged changes, leaving the vault in an inconsistent state.

## [0.13.0] - 2026-03-19

### Changed

- `mnemonic-workflow-hint` is now written as an imperative decision protocol aimed at weaker models: start with `recall` or `list`, inspect with `get`, prefer `update` for existing memories, and only `remember` when nothing relevant matches.
- Phase-aware tool descriptions now front-load prerequisite wording for `remember`, `get`, `update`, `relate`, `consolidate`, and `move_memory` so models do less workflow inference from negative wording alone.

## [0.12.2] - 2026-03-19

### Fixed

- Project vault gitignore is now only created during intentional vault creation (`getOrCreateProjectVault`), not during read-only access via `getProjectVaultIfExists`.

## [0.12.1] - 2026-03-18

### Fixed

- `sync` now surfaces git failures as structured per-phase errors (`fetch`, `pull`, `push`) instead of silently swallowing them — merge conflicts include conflicted file paths and an actionable resolution hint.
- `SyncResult` structured output gains a `gitError` field per vault so callers can distinguish a clean no-op from a failed sync.

## [0.12.0] - 2026-03-15

### Added

- `discover_tags` MCP tool: lists existing tags with usage counts, example note titles, lifecycle distribution, and `isTemporaryOnly` flags for consistent tag terminology across sessions.

## [0.11.3] - 2026-03-15

### Fixed

- `git.add()` index.lock errors now retry with exponential backoff before failing, matching the retry behavior for `git.commit()` failures.
- Retry contract now includes `operation` field indicating whether add or commit failed, so clients can retry appropriately.

## [0.11.2] - 2026-03-15

### Fixed

- `consolidate` with `strategy: "find-clusters"` now includes computed theme groups and relationship clusters in structured output.

## [0.11.1] - 2026-03-15

### Fixed

- Mutating MCP tools now surface actionable git failure details more consistently when persistence only reaches local disk or the staged index. Text responses now include commit errors and retry guidance instead of vague `local-only` outcomes.
- `relate` and `unrelate` now expose the same retry visibility pattern as other mutating tools, making partial-persistence failures easier to diagnose and recover from in local MCP flows.

## [0.11.0] - 2026-03-15

### Added

- Automatic branch change detection now syncs vault state for `cwd`-aware operations after git branch switches, keeping embeddings current without a manual `sync`.

### Fixed

- `remember` now enforces protected-branch policy for explicit `scope: "project"` writes instead of allowing direct commits to protected branches.
- Branch-switch auto-sync now covers the remaining `cwd`-aware memory operations and `execute_migration`, with direct tests for real branch change detection.

## [0.10.0] - 2026-03-14

### Changed

- Performance in hot read paths: `recall` now reuses note reads within a single request instead of re-reading the same note during scoring and formatting.
- Consolidation analysis (`detect-duplicates`, `suggest-merges`) now preloads embeddings once per note and reuses vectors during pairwise similarity checks.
- `Storage.listNotes` and `Storage.listEmbeddings` now load files in parallel to reduce serialized disk I/O while preserving existing output behavior.
- `VaultManager.searchOrder` now avoids duplicate git-root resolution in a single call, reducing unnecessary git subprocess work in read-heavy flows.
- Mutating tools now return deterministic retry metadata when a git commit fails after the mutation is already written, including attempted commit message/body/files and retry safety hints.
- Commit persistence reporting now includes explicit commit-failure details (`git.commit=failed` with `commitError`) so recovery can be automated without reconstructing commit intent.

## [0.9.0] - 2026-03-14

### Added

- `mnemonic-workflow-hint` MCP prompt: optional, on-demand workflow guidance covering the discover → inspect → modify → organize pattern, storage-label model, and `recall` → `get` → `update` preference.
- `remember` tool gains `checkedForExisting` optional boolean field — schema-only agent hint indicating `recall` or `list` was checked before writing.

### Changed

- `remember` tool: tightened "Do not use when" guidance, improved `cwd` and `lifecycle` field descriptions.
- Removed system prompt one-liner from README and website; `SYSTEM_PROMPT.md` is now the canonical agent instructions file and points to `mnemonic-workflow-hint`.

## [0.8.1] - 2026-03-14

### Changed

- The publish workflow now updates the Homebrew formula through an automated pull request instead of pushing directly to `main`.
- `workflow_dispatch` now supports job toggles (`run_npm`, `run_docker`, `run_homebrew`, `run_release`) so partial release failures can be resumed by rerunning only remaining jobs.

## [0.8.0] - 2026-03-14

### Changed

- All MCP tool descriptions rewritten for self-contained routing and sub-vault awareness

### Added

- Homebrew tap support: `brew install danielmarbach/mnemonic/mnemonic-mcp`.
- Git submodule support: project vault creation and identity resolution now walk up through submodule boundaries to the superproject root.
- Multi-vault support: project git roots can contain multiple vault folders (`.mnemonic-<name>`) alongside the primary `.mnemonic/`. Sub-vaults share the primary vault's embeddings directory and appear in `searchOrder`, `allKnownVaults`, and all list/recall operations.
- `move_memory` accepts optional `vaultFolder` parameter to target specific sub-vaults.
- `Storage` accepts optional `embeddingsDirOverride` to redirect where embeddings are stored.
- `Vault` interface gains `vaultFolderName` field.
- `VaultManager` exposes `getVaultByFolder(cwd, folderName)` method.

## [0.7.0] - 2026-03-13

### Added

- Protected-branch one-time override input (`allowProtectedBranch`) for additional mutating tools that can commit to project vaults: `update`, `forget`, `move_memory`, and `consolidate` (mutating strategies).
- Integration coverage for protected-branch policy now verifies ask/override flows across `update`, `forget`, `move_memory`, and `consolidate` in addition to `remember`.

### Changed

- Protected-branch policy enforcement now applies consistently to automatic project-vault commits from mutating tools, not just `remember`. Affected paths include `update`, `forget`, `move_memory`, and mutating `consolidate` strategies (`execute-merge`, `prune-superseded`).
- Protected-branch guidance text now references the active tool when suggesting one-time override retries.
- Tool descriptions/docs were updated to reflect cross-tool protected-branch behavior in `README.md`, `AGENT.md`, and `docs/index.html`.

## [0.6.0] - 2026-03-13

### Added

- Protected-branch policy support for automatic `remember` project-vault commits. `ProjectMemoryPolicy` now supports `protectedBranchBehavior` (`ask` | `block` | `allow`) and `protectedBranchPatterns` (glob-like patterns). Built-in patterns are `main`, `master`, and `release*`.
- `remember` now accepts `allowProtectedBranch` as a one-time override when a protected-branch policy would otherwise ask or block.

### Changed

- `set_project_memory_policy` and `get_project_memory_policy` now manage and display protected-branch settings in addition to write-scope and consolidation defaults.
- `remember` now checks the current local git branch before automatic project-vault commits (scope omitted) and follows protected-branch policy with actionable guidance.

## [0.5.1] - 2026-03-12

### Fixed

- `GitOps.commitWithStatus` now passes the explicit file list to `git commit` so that staged changes outside the vault are never accidentally included in a mnemonic commit. Previously `git.commit(message)` was called with no path arguments, which committed everything in the index — including unrelated files that happened to be staged in the same repo.
- `consolidate` `execute-merge` no longer creates a `.mnemonic/` directory as a side effect when `cwd` points to a project that has not adopted mnemonic. Previously `executeMerge` called `getOrCreateProjectVault(cwd)` unconditionally, initialising the project vault even when all source notes lived in the main vault. It now calls `getProjectVaultIfExists`, consistent with the unadopted-project protection already present in `remember`.

## [0.5.0] - 2026-03-12

### Changed

- **Self-describing tools — no system prompt required.** All 22 MCP tools now include detailed descriptions with "use when" / "do not use when" decision boundaries, follow-up tool hints, and side-effect documentation. Tool-level `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) are set on every tool. Parameter descriptions are enriched with semantics, examples, and guidance (e.g. `lifecycle`, `summary`, `cwd`, `scope`). The 141-line `SYSTEM_PROMPT.md` has been replaced by a one-liner fallback — models discover correct behavior from tool metadata alone.
- Upgraded `zod` to `^4.3.6` and aligned schema declarations with Zod v4's stricter `z.record` signature to keep MCP structured-output validation and type-checking consistent.

## [0.4.1] - 2026-03-11

### Added

- Docker image published to `danielmarbach/mnemonic-mcp` on Docker Hub for `linux/amd64` and `linux/arm64`. Tagged with the release version and `latest`.

### Fixed

- `list_migrations` now returns structured content that matches its declared MCP output schema. The handler already included `totalPending`, but the zod schema omitted it, causing the tool to fail with a structured-content validation error instead of listing migrations.

## [0.4.0] - 2026-03-11

### Added

- Unadopted project detection in `remember`: when a project has no saved memory policy and no existing `.mnemonic/` directory, mnemonic now asks which vault to use instead of silently creating `.mnemonic/`. The prompt distinguishes first-time adoption from an explicit `ask` policy, and hints to call `set_project_memory_policy` to avoid being prompted again.

## [0.3.2] - 2026-03-11

### Fixed

- `consolidate` `execute-merge` now resolves `sourceIds` from the full vault scan instead of the scope-filtered note list. Previously, merging a purely global note with a project-associated note in a single call silently failed with "Source note not found" because each scope filter excluded the other scope's notes. Explicit `sourceIds` now bypass scope filtering — the caller owns the scope decision.

## [0.3.1] - 2026-03-11

### Fixed

- Path resolution now correctly supports home-directory shorthand (`~`) for user-configurable paths before absolute resolution. `VAULT_PATH` and `CLAUDE_HOME` no longer resolve to accidental cwd-relative paths when configured with tildes.
- `import-claude-memory` now applies the same home-aware path resolution to CLI options (`--cwd`, `--claude-home`) for consistent behavior across absolute and home-based paths.

## [0.3.0] - 2026-03-10

### Added

- `recall` now backfills missing and stale embeddings on demand before searching. Notes that arrived via `git pull` without a local embedding, or that were edited directly in an editor after their embedding was written, are re-embedded automatically. If Ollama is unavailable the backfill fails silently and recall continues with existing embeddings.

### Fixed

- `parseNote` in `Storage` now converts gray-matter `Date` objects to ISO strings for `createdAt` and `updatedAt`. YAML frontmatter with unquoted ISO timestamps is parsed by gray-matter as JS `Date` instances; notes arriving via `git pull` from another machine were affected, causing output validation errors on recall.
- `pushWithStatus` in `GitOps` now returns `{ status: "failed", error }` instead of throwing on push failure. Previously, any push error caused mutating MCP tools (`remember`, `update`, `consolidate`, etc.) to return `isError: true` even though the note was committed successfully. The `PersistenceStatus` schema gains a `"failed"` push status and a `pushError` field to surface the failure detail without blocking the operation.
- `consolidate` `execute-merge` now reuses an existing consolidated target note on retry when the same source notes already point to the same `supersedes` target with the same title. This prevents duplicate consolidated notes after partial-success retry flows and keeps repeated merge attempts idempotent without requiring caller-supplied ids.

## [0.2.0] - 2026-03-10

### Added

- `mnemonic import-claude-memory` CLI command imports Claude Code auto-memory notes into the vault. Each `##` heading becomes a separate note tagged `claude-memory` and `imported`. Safe to re-run — notes whose titles already exist are skipped.
- `mutationPushMode` config option controls when mutating writes auto-push to the remote: `main-only` (default), `all`, or `none`. Prevents push failures on unpublished project branches while keeping the main vault in sync automatically.

### Changed

- Published to the public npm registry with provenance attestation via OIDC trusted publishing. No authentication required to install.
- Renovate configured for automated dependency updates.

## [0.1.0] - 2026-03-08

First public release candidate.

### Added

- Plain markdown + JSON storage with git-backed main and project vaults.
- MCP tools for capture, recall, relationships, consolidation, project identity, policies, migrations, and vault operations.
- Project-scoped memory routing with separate storage location and project association semantics.
- Structured MCP responses for tool consumers.
- Migration framework with per-vault schema versioning and `v0.1.0-backfill-memory-versions`.
- CI-safe MCP integration tests plus unit coverage for storage, vault routing, and migration behavior.

### Changed

- `move_memory` now rewrites project metadata when moving into a project vault and preserves project association when moving to the main vault.
- Migration execution now serializes per vault to avoid concurrent atomic-write collisions.
- Legacy notes normalize missing or invalid `memoryVersion` values to `0` when read.
- Vault search order now stays focused on the current project vault plus main vault fallback.

### Fixed

- Malformed markdown files without frontmatter are no longer treated as valid notes.
- Explicit migration runs now persist schema version updates correctly.
- Recent stale migration, storage, and vault tests were reconciled with the actual runtime invariants.

### Caveats

- This is still an early release. Storage format, migration flow, and some MCP ergonomics may continue to evolve.
- Existing vaults should be considered migratable rather than permanently stable at this stage.
- Ollama is required locally for embeddings; CI uses a fake embeddings endpoint for hermetic tests.
