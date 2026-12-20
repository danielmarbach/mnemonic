import { z } from "zod";
import { performance } from "perf_hooks";
import path from "path";
import type { McpServer } from "@modelcontextprotocol/server";
import { requestProgress } from "../helpers/progress.js";
import type { ServerContext } from "../server-context.js";
import type { Vault } from "../vault.js";
import type { Note, NoteMetadata, NoteLifecycle, RelationshipType } from "../storage.js";
import { memoryId } from "../brands.js";
import { hasNoteContent } from "../storage.js";
import {
  Confidence,
  RecallResult,
  RecallResultSchema,
  RetrievalEvidence,
  RelationshipPreview,
  ProjectRef,
  type NoteProjection,
  type RecallRetrievalCoverage,
} from "../structured-content.js";
import {
  checkEmbeddingCompatibility,
  currentEmbeddingIdentity,
  embed,
  safeCosineSimilarity,
} from "../embeddings.js";
import {
  detectTemporalQueryHint,
  shouldApplyTemporalFiltering,
  isWithinTemporalFilterWindow,
  computeTemporalRecencyBoost,
  computeHybridScore,
  selectRecallResults,
  selectWorkflowResults,
  applyLexicalReranking,
  resolveDiscoveredVaults,
  applyCanonicalExplanationPromotion,
  applyGraphSpreadingActivation,
  recallCandidateIdentity,
  shouldGateGlobalCandidate,
  partitionGatedCandidates,
  type ScoredRecallCandidate,
} from "../recall.js";
import { attempt } from "../error-utils.js";
import {
  getOrBuildVaultEmbeddings,
  getOrBuildVaultNoteList,
  setSessionCachedProjection,
  getSessionCachedProjection,
  recordSessionNoteAccess,
  setSessionCachedNote,
  getSessionCachedNote,
  setSessionCachedEmbeddings,
} from "../cache.js";
import {
  buildLexicalText,
  extractProjectionSummary,
  getOrBuildProjection,
  getProjection,
  isProjectionStale,
} from "../projections.js";
import { selectQuerySnippet } from "../recall-snippet.js";
import { embedMissingNotes } from "../helpers/embed.js";
import {
  ensureBranchSynced,
  resolveProject,
  noteProjectRef,
  projectParam,
  missingCwdHint,
} from "../helpers/project.js";
import { storageLabel } from "../helpers/vault.js";
import {
  formatNote,
  formatNoteBrief,
  formatTemporalHistory,
  formatRelationshipPreview,
  toRecallFreshness,
  toRecallRankBand,
  formatRetrievalEvidenceHint,
} from "../helpers/index.js";
import {
  getNoteProvenance,
  buildTemporalHistoryEntry,
  computeConfidence,
  computeSignalStrength,
} from "../provenance.js";
import { enrichTemporalHistory } from "../temporal-interpretation.js";
import { getRelationshipPreview } from "../relationships.js";
import {
  collectLexicalCandidates,
  buildRecallCandidateContext,
  identifyHighPriorityAnchors,
  computeRecallDiversity,
  computeRecallRetrievalCoverage,
  ATTACHMENT_BOOST,
  DOCUMENT_CHUNK_PRIOR,
} from "./recall-helpers.js";
import {
  collectDocumentChunkCandidates,
  getDocumentSourceAttachmentIds,
} from "../document-recall.js";
import { getCurrentGeneration } from "../generation-storage.js";
import { lazyLoadGeneration } from "../document-lazy-load.js";

export function registerRecallTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "recall",
    {
      title: "Recall",
      description:
        'Supports opt-in temporal mode (`mode: "temporal"`) for git-backed history and workflow mode (`mode: "workflow"`) for RPIR chain reconstruction.\n\n' +
        "Use this when:\n" +
        "- You know the topic but not the exact memory id\n" +
        "- Starting a session and want relevant prior context\n" +
        "- Checking whether a memory already exists before creating another\n" +
        "- You want to inspect how a note evolved over time\n\n" +
        "Do not use this when:\n" +
        "- You already know the exact id; use `get`\n" +
        "- You just want to browse by tags or scope; use `list`\n\n" +
        'Returns: ranked matches (id, title, score, vault, tags, lifecycle, updatedAt). By default (`detail: "brief"`) the text shows each note\'s summary plus the passage that best matches the query, not the full body; call `get` with the listed ids for full content, or pass `detail: "full"` to inline full bodies. Also 1-hop relationship previews on top results, temporal history (mode: temporal), retrieval evidence (evidence: compact), including optional score decomposition and an `identifier` channel with identifierRank when the query contains an exact identifier such as `buildNoteWarnings` or `RRF_K`, and a `full-text` channel with fullTextRank when nearly all distinctive query words appear anywhere in the note body, diagnostics: recallScopeNoteCount, diversity, retrievalCoverage, signalStrength, plus derived-scope gating fields: suppressedGlobalCount (weak global matches held back) and widenedScope (recall widened after an empty admitted pool).\n' +
        "Document-source attachments return documentChunks (kind, chunkId, documentId, score, boosted, semanticScore, lexicalScore, sourcePath, headingAncestry, excerpt, attachmentId, sourceMediaType, extractionMetadata, indexedCommit, generationId, retrievalHandle); chunks rank below memories by default and render inline in the ranked list.\n\n" +
        "Typical next step:\n" +
        "- Use `get`, `update`, `relate`, or `consolidate` based on the results.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: z.object({
        query: z
          .string()
          .describe(
            "Natural-language search query describing the topic, decision, bug, preference, or context you want to find.",
          ),
        cwd: projectParam,
        limit: z.number().int().min(1).max(20).optional().default(ctx.defaultRecallLimit),
        minSimilarity: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .default(ctx.defaultMinSimilarity)
          .describe(
            "Minimum similarity for semantic candidates. Lexical and graph channels remain independently bounded.",
          ),
        mode: z
          .enum(["default", "temporal", "workflow"])
          .optional()
          .default("default")
          .describe(
            "Use `temporal` for compact git-backed history, or `workflow` for RPIR-oriented chain reconstruction.",
          ),
        verbose: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Only meaningful with `mode: "temporal"`. Adds richer stats-based history context without returning raw diffs.',
          ),
        evidence: z
          .enum(["compact"])
          .optional()
          .describe(
            "Optional retrieval rationale. Omit for default output; use `compact` for bounded rank and lineage signals.",
          ),
        detail: z
          .enum(["brief", "full"])
          .optional()
          .default("brief")
          .describe(
            "Text detail per result. `brief` (default) shows the summary and the best-matching passage; call `get` for full content. `full` inlines every note body and costs far more tokens.",
          ),
        tags: z
          .array(z.string())
          .optional()
          .describe("Filter results to notes with all of these tags."),
        scope: z
          .enum(["project", "global", "all"])
          .optional()
          .describe(
            "'project' = this project's memories and attached vault notes, " +
              "'global' = memories in the main/global vault (may include project-tagged personal notes), " +
              "'all' = both, with project notes boosted. " +
              "When omitted with a cwd-resolved project, scope is derived: semantic matches from " +
              "unassociated global notes must be curated (alwaysLoad) or strongly matching to appear; " +
              "exact-wording lexical and graph-linked matches still apply. " +
              "Explicit values disable derived gating — pass 'all' to always include everything.",
          ),
        lifecycle: z
          .enum(["temporary", "permanent"])
          .optional()
          .describe(
            "Filter results by lifecycle. Useful for recovering working-state with `lifecycle: temporary` after `project_memory_summary` orientation.",
          ),
      }),
      outputSchema: RecallResultSchema,
    },
    async (
      { query, cwd, limit, minSimilarity, mode, verbose, evidence, detail, tags, scope, lifecycle },
      requestCtx,
    ) => {
      const t0Recall = performance.now();
      const report = requestProgress(requestCtx);
      await ensureBranchSynced(ctx, cwd, report);

      const project = await resolveProject(ctx, cwd);
      // Derived default scope: when the caller omitted scope and a project was
      // resolved, unassociated main-vault ("global") semantic candidates are
      // held back (subBarGlobal) unless curated (alwaysLoad) or strongly
      // matching. Explicit scopes run fully ungated.
      const gateActive = scope === undefined && project !== undefined;
      const cwdHint = missingCwdHint(cwd);
      // Fail-soft: if the query embedding cannot be generated (Ollama down, model
      // not pulled, quota exceeded), skip semantic memory scoring but keep the
      // lexical projection channel and document-source chunks (which are lexical
      // only). Consistent with the embedMissingNotes fail-soft below.
      const queryEmbed = await attempt("recall:embed-query", () => embed(query));
      const queryVec: number[] | null = queryEmbed.ok ? queryEmbed.value : null;
      const vaults = await ctx.vaultManager.searchOrder(cwd, project?.id);

      let effectiveLimit = limit;
      let recallScopeNoteCount: number | undefined;
      if (project) {
        const scopeResult = await attempt("recall:scope-notes", async () => {
          let totalVisible = 0;
          for (const vault of vaults) {
            const noteList = await getOrBuildVaultNoteList(project.id, vault);
            if (noteList) {
              totalVisible += noteList.length;
            }
          }
          recallScopeNoteCount = totalVisible;
          if (limit >= ctx.defaultRecallLimit && totalVisible <= 25) {
            effectiveLimit = Math.min(totalVisible, 20);
          }
        });
        if (!scopeResult.ok) {
          // fail-soft: use configured limit
        }
      }
      const noteCache = new Map<string, Note>();

      const noteCacheKey = (vault: Vault, id: string): string =>
        `${vault.storage.vaultPath}::${id}`;
      const readCachedNote = async (vault: Vault, id: string): Promise<Note | null> => {
        // Check session cache first (populated when getOrBuildVaultEmbeddings was called)
        if (project) {
          const sessionNote = getSessionCachedNote(project.id, vault.storage.vaultPath, id);
          if (sessionNote !== undefined) {
            // The vault cache stores metadata-only notes (frontmatter, no
            // content field). When full content is needed, fall through to a
            // full read and refresh the session cache with the full note.
            if (hasNoteContent(sessionNote)) {
              return sessionNote;
            }
            const fullNote = await vault.storage.readNote(memoryId(id));
            if (fullNote) {
              setSessionCachedNote(project.id, vault.storage.vaultPath, fullNote);
              noteCache.set(noteCacheKey(vault, id), fullNote);
            }
            return fullNote;
          }
        }
        const key = noteCacheKey(vault, id);
        const cached = noteCache.get(key);
        if (cached) {
          return cached;
        }

        const note = await vault.storage.readNote(memoryId(id));
        if (note) {
          noteCache.set(key, note);
        }

        return note;
      };

      // Metadata-only reader for the graph-spread pipeline. Vault resolution
      // and graph filtering only need frontmatter (project, tags, lifecycle,
      // updatedAt), so they read metadata — from the session cache when warm,
      // else readNoteMetadata — and defer full-body hydration to projection
      // rebuilds and final rendering. Reading full bodies here would duplicate
      // the eager hydration the final loop performs on selected results.
      const readCachedMetadata = async (vault: Vault, id: string): Promise<NoteMetadata | null> => {
        if (project) {
          const sessionNote = getSessionCachedNote(project.id, vault.storage.vaultPath, id);
          if (sessionNote !== undefined) {
            return sessionNote;
          }
        }
        return vault.storage.readNoteMetadata(memoryId(id)).catch(() => null);
      };

      // Shared projection loader for this recall. Projections are the single
      // source of body-derived structural signals (contentSignals + projection
      // text). Loading one per candidate here lets the semantic context and the
      // lexical reranking path reuse the same projection — and the same session
      // cache — instead of re-reading each note body. Steady-state recalls
      // (projections current) avoid full-body reads entirely; only genuinely
      // stale or missing projections force a hydrate + rebuild.
      const projectionsByKey = new Map<string, NoteProjection>();
      const loadProjection = async (
        vault: Vault,
        id: string,
      ): Promise<NoteProjection | undefined> => {
        const identityKey = `${vault.storage.vaultPath}::${id}`;
        const inFlight = projectionsByKey.get(identityKey);
        if (inFlight) return inFlight;

        const meta = project
          ? getSessionCachedNote(project.id, vault.storage.vaultPath, id)
          : await vault.storage.readNoteMetadata(memoryId(id)).catch(() => null);
        if (!meta) return undefined;

        if (project) {
          const cached = getSessionCachedProjection(project.id, vault.storage.vaultPath, id);
          if (cached && !isProjectionStale(meta, cached)) {
            projectionsByKey.set(identityKey, cached);
            return cached;
          }
        }
        const stored = await getProjection(vault.storage, id).catch(() => null);
        if (stored && !isProjectionStale(meta, stored)) {
          projectionsByKey.set(identityKey, stored);
          if (project) {
            setSessionCachedProjection(project.id, vault.storage.vaultPath, id, stored);
          }
          return stored;
        }

        const fullNote = hasNoteContent(meta) ? meta : await readCachedNote(vault, id);
        if (!fullNote) return undefined;
        const rebuilt = await getOrBuildProjection(vault.storage, fullNote).catch(() => undefined);
        if (rebuilt) {
          projectionsByKey.set(identityKey, rebuilt);
          if (project) {
            setSessionCachedProjection(project.id, vault.storage.vaultPath, id, rebuilt);
          }
        }
        return rebuilt;
      };

      // Warm the vault caches (metadata + embeddings) so the lazy embedding
      // backfill below can determine stale/missing IDs from already-loaded
      // snapshots instead of re-reading the corpus. The scoring loop below
      // reuses the same cached lists, so this adds no extra I/O.
      if (project) {
        await Promise.all(
          vaults.map(async (vault) => {
            await getOrBuildVaultNoteList(project.id, vault);
            await getOrBuildVaultEmbeddings(project.id, vault);
          }),
        );
      }

      await Promise.allSettled(
        vaults.map(async (vault) => {
          const notes = project ? await getOrBuildVaultNoteList(project.id, vault) : undefined;
          const embeddings = project
            ? await getOrBuildVaultEmbeddings(project.id, vault)
            : undefined;
          const result = await embedMissingNotes(
            ctx,
            vault.storage,
            undefined,
            false,
            {
              notes: notes ?? undefined,
              embeddings: embeddings ?? undefined,
            },
            report,
            `Embedding notes in ${storageLabel(vault)}`,
          ).catch(() => {
            /* best-effort: don't block recall if Ollama is down */
            return null;
          });
          // Backfill writes new embeddings to disk; merge them into the in-memory
          // snapshot so the scoring loop below sees them and future recalls don't
          // re-embed the same notes as still-missing. Only the project path uses
          // the embedding cache — non-project recalls read embeddings fresh.
          if (project && result && result.embeddings.length > 0) {
            setSessionCachedEmbeddings(project.id, vault.storage.vaultPath, result.embeddings);
          }
        }),
      );

      const scored: ScoredRecallCandidate[] = [];
      const temporalQueryHint = detectTemporalQueryHint(query);
      const applyTemporalFilter = shouldApplyTemporalFiltering(temporalQueryHint);
      const temporalFilterWindowDays = applyTemporalFilter
        ? temporalQueryHint?.filterWindowDays
        : undefined;

      for (const vault of vaults) {
        if (!queryVec) continue; // embedding unavailable -> lexical + document channels still run
        const embeddings = project
          ? ((await getOrBuildVaultEmbeddings(project.id, vault)) ??
            (await vault.storage.listEmbeddings()))
          : await vault.storage.listEmbeddings();

        for (const rec of embeddings) {
          if (
            checkEmbeddingCompatibility(rec, currentEmbeddingIdentity, queryVec.length).status !==
            "compatible"
          )
            continue;
          const rawScore = safeCosineSimilarity(queryVec, rec.embedding);
          if (rawScore === undefined) continue;
          if (rawScore < minSimilarity) continue;

          const meta = project
            ? getSessionCachedNote(project.id, vault.storage.vaultPath, rec.id)
            : await vault.storage.readNoteMetadata(memoryId(rec.id)).catch(() => null);
          if (!meta) continue;

          if (tags && tags.length > 0) {
            const noteTags = new Set(meta.tags);
            if (!tags.every((t) => noteTags.has(t))) continue;
          }

          if (lifecycle && meta.lifecycle !== lifecycle) {
            continue;
          }

          const isCurrentProject = project && meta.project === project.id;
          const isAttachedVault = vault.provenance === "project-attached";

          if (scope === "project") {
            if (!isCurrentProject && !isAttachedVault) continue;
          } else if (scope === "global") {
            // Global scope returns all notes in the main vault, regardless of
            // project field. Notes in the main vault may carry a project tag
            // (e.g., memories about a repo you don't own, stored globally).
            // Skip only non-main vaults (project-local and project-attached).
            if (vault.provenance !== "main") continue;
          }

          const gatedByDerivedScope = shouldGateGlobalCandidate({
            gateActive,
            vaultProvenance: vault.provenance,
            isCurrentProject: Boolean(isCurrentProject),
            isAttachedVault,
            alwaysLoad: meta.alwaysLoad,
            rawScore,
            minSimilarity,
          });

          if (
            applyTemporalFilter &&
            temporalFilterWindowDays !== undefined &&
            !isWithinTemporalFilterWindow(meta.updatedAt, temporalFilterWindowDays)
          ) {
            continue;
          }

          // Build candidate context from metadata plus the projection's
          // persisted content signals — no full-body read for steady-state
          // recalls. Body hydration is deferred to the final selected results.
          // If the projection cannot be loaded (e.g. the note is unreadable and
          // has no current projection), skip the candidate entirely rather than
          // scoring it with empty signals: it could otherwise displace a
          // readable note and then vanish during rendering.
          const projection = await loadProjection(vault, rec.id);
          if (!projection) continue;
          const context = buildRecallCandidateContext(meta, projection.contentSignals);
          const temporalBoost = temporalQueryHint
            ? computeTemporalRecencyBoost(meta.updatedAt, temporalQueryHint)
            : 0;
          const scopeBoost = isCurrentProject
            ? ctx.projectScopeBoost
            : isAttachedVault
              ? ATTACHMENT_BOOST
              : 0;
          const boost = scopeBoost + context.metadataBoost + temporalBoost;
          scored.push({
            id: rec.id,
            identityKey: `${vault.storage.vaultPath}::${rec.id}`,
            score: rawScore,
            semanticScore: rawScore,
            semanticScoreForPromotion: rawScore,
            lexicalChannelCandidate: false,
            projectPrior: scopeBoost,
            temporalPrior: temporalBoost,
            metadataPrior: context.metadataBoost,
            boosted: rawScore + boost,
            vault,
            isCurrentProject: Boolean(isCurrentProject),
            subBarGlobal: gatedByDerivedScope || undefined,
            lifecycle: context.lifecycle,
            relatedCount: context.relatedCount,
            connectionDiversity: context.connectionDiversity,
            structureScore: context.structureScore,
            metadata: context.metadata,
          });
        }
      }

      const projectionTexts = new Map<string, string>();
      const noteRelationships = new Map<
        string,
        Array<{ id: string; type: RelationshipType; vaultPath?: string }>
      >();
      for (const candidate of scored) {
        const identityKey = recallCandidateIdentity(candidate);
        const meta = project
          ? getSessionCachedNote(project.id, candidate.vault.storage.vaultPath, candidate.id)
          : await candidate.vault.storage
              .readNoteMetadata(memoryId(candidate.id))
              .catch(() => null);
        if (!meta) {
          continue;
        }

        if (meta.relatedTo && meta.relatedTo.length > 0) {
          noteRelationships.set(
            identityKey,
            meta.relatedTo.map((r) => ({ id: r.id, type: r.type, vaultPath: r.vaultPath })),
          );
        }

        // Reuse the projection already loaded for semantic context (or load it
        // now), avoiding a redundant full-body read for each scored candidate.
        const projection = await loadProjection(candidate.vault, candidate.id);
        if (!projection) {
          continue;
        }

        projectionTexts.set(identityKey, buildLexicalText(projection));
      }

      // Apply lexical reranking over semantic candidates (fail-soft)
      const getProjectionText = (
        id: string,
        candidate?: ScoredRecallCandidate,
      ): string | undefined => {
        const identityKey = candidate ? recallCandidateIdentity(candidate) : id;
        const inlineProjection = projectionTexts.get(identityKey);
        if (inlineProjection) {
          return inlineProjection;
        }
        if (project && candidate) {
          const cached = getSessionCachedProjection(
            project.id,
            candidate.vault.storage.vaultPath,
            id,
          );
          if (cached) return buildLexicalText(cached);
        }
        return undefined;
      };
      const reranked = applyLexicalReranking(scored, query, getProjectionText);

      // Apply graph spreading activation: traverse related notes and boost their scores
      const preSpreadIds = new Set(reranked.map((candidate) => recallCandidateIdentity(candidate)));
      const getNoteRelationships = (
        id: string,
        vault: Vault,
      ): Array<{ id: string; type: RelationshipType; vaultPath?: string }> | undefined => {
        return noteRelationships.get(`${vault.storage.vaultPath}::${id}`);
      };
      const withGraphSpread = applyGraphSpreadingActivation(reranked, getNoteRelationships);

      // Resolve correct vault for graph-discovered candidates that inherited their
      // entry point's vault instead of their own.
      await resolveDiscoveredVaults(withGraphSpread, preSpreadIds, async (id, candidate) => {
        const separator = candidate.identityKey?.lastIndexOf("::") ?? -1;
        const targetVaultPath =
          separator >= 0 ? candidate.identityKey?.slice(0, separator) : undefined;
        const candidateVaults = targetVaultPath
          ? vaults.filter((vault) => vault.storage.vaultPath === targetVaultPath)
          : vaults;
        for (const v of candidateVaults) {
          const meta = await readCachedMetadata(v, id);
          if (meta) {
            const isCurrentProject = project ? meta.project === project.id : false;
            return { vault: v, isCurrentProject };
          }
        }
        return undefined;
      });

      // Graph candidates must obey the same visibility and temporal policies as
      // semantic candidates after their vault has been resolved.
      const graphFiltered: ScoredRecallCandidate[] = [];
      for (const candidate of withGraphSpread) {
        if (preSpreadIds.has(recallCandidateIdentity(candidate))) {
          graphFiltered.push(candidate);
          continue;
        }

        const meta = await readCachedMetadata(candidate.vault, candidate.id);
        if (!meta) continue;
        if (tags && tags.length > 0 && !tags.every((tag) => meta.tags.includes(tag))) continue;
        if (lifecycle && meta.lifecycle !== lifecycle) continue;
        const isAttachedVault = candidate.vault.provenance === "project-attached";
        if (scope === "project" && !candidate.isCurrentProject && !isAttachedVault) continue;
        if (scope === "global" && candidate.vault.provenance !== "main") continue;
        if (
          applyTemporalFilter &&
          temporalFilterWindowDays !== undefined &&
          !isWithinTemporalFilterWindow(meta.updatedAt, temporalFilterWindowDays)
        ) {
          continue;
        }

        candidate.projectPrior = candidate.isCurrentProject
          ? ctx.projectScopeBoost
          : isAttachedVault
            ? ATTACHMENT_BOOST
            : 0;
        candidate.temporalPrior = 0;
        candidate.metadataPrior = 0;
        candidate.boosted = candidate.projectPrior;
        graphFiltered.push(candidate);
      }

      // Lexical retrieval is an independent bounded channel. It runs for every
      // recall, including when semantic retrieval is strong, and is not gated by
      // minSimilarity because that option applies to semantic candidates only.
      const lexicalCandidates = await collectLexicalCandidates(
        vaults,
        query,
        temporalQueryHint,
        project ?? undefined,
        scope,
        tags,
        lifecycle,
        graphFiltered,
      );
      const candidatesById = new Map(
        graphFiltered.map((candidate) => [recallCandidateIdentity(candidate), candidate]),
      );
      for (const lexicalCandidate of lexicalCandidates) {
        const existing = candidatesById.get(recallCandidateIdentity(lexicalCandidate));
        if (existing) {
          if (lexicalCandidate.lexicalChannelCandidate === true) {
            existing.lexicalChannelCandidate = true;
            existing.lexicalChannelScore = lexicalCandidate.lexicalChannelScore;
          }
          existing.identifierMatchCount = lexicalCandidate.identifierMatchCount;
          existing.fullTextScore = lexicalCandidate.fullTextScore;
          existing.lexicalScore = lexicalCandidate.lexicalScore;
          existing.projectPrior = existing.projectPrior ?? lexicalCandidate.projectPrior;
          existing.temporalPrior = existing.temporalPrior ?? lexicalCandidate.temporalPrior;
          existing.metadataPrior = existing.metadataPrior ?? lexicalCandidate.metadataPrior;
          // Exact-token lexical or identifier evidence overrides the derived-scope bar.
          existing.subBarGlobal = false;
        } else {
          candidatesById.set(recallCandidateIdentity(lexicalCandidate), lexicalCandidate);
        }
      }
      const promoted = applyCanonicalExplanationPromotion([...candidatesById.values()]);

      const selectTop = (
        pool: ScoredRecallCandidate[],
        options?: { includeSubBar?: boolean },
      ): ScoredRecallCandidate[] =>
        mode === "workflow"
          ? selectWorkflowResults(pool, effectiveLimit, scope, options)
          : selectRecallResults(pool, effectiveLimit, scope, options);

      const { visible, gated } = partitionGatedCandidates(promoted);
      let top = selectTop(visible);
      let widenedScope = false;

      // Collect document chunks from document-source attachments BEFORE the
      // empty-memory early return. External documents are the primary fallback
      // when no managed memory matches, so they must be collected regardless of
      // whether `top` has memory candidates. Excluded from temporal/workflow
      // mode and tag/lifecycle filters (plan Stage 6).
      const documentChunks: NonNullable<RecallResult["documentChunks"]> = [];
      const hasTagFilter = tags && tags.length > 0;
      const hasLifecycleFilter = lifecycle !== undefined;
      const isDefaultMode = mode === undefined || mode === "default";
      if (
        project &&
        (scope === undefined || scope === "all" || scope === "project") &&
        isDefaultMode &&
        !hasTagFilter &&
        !hasLifecycleFilter
      ) {
        const attachmentConfigs = await ctx.configStore.getProjectAttachments(project.id);
        const docSourceAttachmentIds = getDocumentSourceAttachmentIds(attachmentConfigs);
        if (docSourceAttachmentIds.length > 0) {
          // Chunk embeddings (and the lazy-load manifest) live under the
          // project vault's embeddings directory
          // (<gitRoot>/.mnemonic/embeddings/doc-source/<attachmentId>/) when a
          // project vault exists, and under the main vault
          // (~/mnemonic-vault/embeddings/doc-source/<attachmentId>/) otherwise
          // (global storage policy). The attachmentId UUID is globally unique,
          // so no project namespace is needed. Mirror sync.ts so the recall
          // path resolves the same base directory.
          const projectVault = cwd ? await ctx.vaultManager.getProjectVaultIfExists(cwd) : null;
          const docSourceBase = projectVault
            ? path.join(projectVault.storage.embeddingsDir, "doc-source")
            : path.join(ctx.vaultManager.main.storage.embeddingsDir, "doc-source");

          // Lazy-load any in-memory generation that was dropped by a server
          // restart. Only the persisted manifest + chunk embeddings survive
          // across processes; the generation object itself is rebuilt from git
          // on demand and republished. Guarded by the per-project/attachment
          // lock so concurrent recalls do not rebuild the same generation.
          await Promise.all(
            docSourceAttachmentIds.map(async (attachmentId) => {
              if (getCurrentGeneration(project.id, attachmentId)) return;
              const docConfig = attachmentConfigs.find(
                (a) => a.attachmentId === attachmentId && a.kind === "document-source",
              );
              if (!docConfig || docConfig.kind !== "document-source") return;
              await lazyLoadGeneration(
                project.id,
                attachmentId,
                docConfig,
                ctx,
                docSourceBase,
              ).catch(() => null);
            }),
          );

          const candidates = collectDocumentChunkCandidates(
            project.id,
            docSourceAttachmentIds,
            query,
            limit,
            queryVec,
          );
          for (const candidate of candidates) {
            const generation = getCurrentGeneration(project.id, candidate.attachmentId);
            const doc = generation?.documents.get(candidate.documentId);
            documentChunks.push({
              kind: "document-chunk",
              chunkId: candidate.chunkId,
              documentId: candidate.documentId,
              score: candidate.score,
              boosted: candidate.score,
              semanticScore: candidate.semanticScore,
              lexicalScore: candidate.lexicalScore,
              sourcePath: doc?.sourcePath ?? candidate.sourcePath,
              headingAncestry: candidate.headingAncestry,
              excerpt: candidate.excerpt,
              attachmentId: candidate.attachmentId,
              sourceMediaType: doc?.sourceMediaType ?? "text/markdown",
              extractionMetadata: doc?.extractionMetadata,
              indexedCommit: candidate.indexedCommit,
              generationId: candidate.generationId,
              retrievalHandle: `chunk:${candidate.chunkId}`,
            });
          }
        }
      }

      // Empty-pool lift: when derived gating held back every significant
      // candidate and yielded nothing (and no document chunks either), re-select
      // from the unfiltered pool — missing everything is worse than weak matches.
      if (top.length === 0 && gated.length > 0 && documentChunks.length === 0) {
        top = selectTop(promoted, { includeSubBar: true });
        widenedScope = top.length > 0;
      }

      if (top.length === 0 && documentChunks.length === 0) {
        const structuredContent: RecallResult = {
          action: "recalled",
          query,
          scope: scope || "all",
          recallScopeNoteCount,
          results: [],
        };
        return {
          content: [{ type: "text", text: `No memories found matching that query.${cwdHint}` }],
          structuredContent,
        };
      }

      const header = project
        ? `Recall results for project **${project.name}** (scope: ${scope ?? "all"}):`
        : `Recall results (global):`;

      const gatingNotices: string[] = [];
      if (widenedScope) {
        gatingNotices.push("no project-scoped matches; showing all matches");
      } else if (gated.length > 0) {
        gatingNotices.push(
          `${gated.length} weak global matches suppressed — pass scope: 'all' to include them`,
        );
      }
      const gatingNoticeLine = gatingNotices.length > 0 ? `\n${gatingNotices.join(" | ")}` : "";
      // Structured counterpart of the text notices: the suppression count is
      // only meaningful when the gated candidates stayed suppressed (a lift
      // re-admitted them), matching the text rendering exactly.
      const suppressedGlobalCount =
        gateActive && !widenedScope && gated.length > 0 ? gated.length : undefined;

      const noteEntries: Array<{ kind: "note"; score: number; sortKey: string; text: string }> = [];
      const structuredResults: Array<{
        id: string;
        title: string;
        score: number;
        boosted: number;
        project?: ProjectRef;
        vault: string;
        tags: string[];
        lifecycle: NoteLifecycle;
        role?: Note["role"];
        updatedAt: string;
        provenance?: {
          lastUpdatedAt: string;
          lastCommitHash: string;
          lastCommitMessage: string;
          recentlyChanged: boolean;
        };
        confidence?: Confidence;
        signalStrength?: number;
        history?: Array<{
          commitHash: string;
          timestamp: string;
          message: string;
          summary?: string;
          stats?: {
            additions: number;
            deletions: number;
            filesChanged: number;
            changeType: "metadata-only change" | "minor edit" | "substantial update";
          };
        }>;
        historySummary?: string;
        relationships?: RelationshipPreview;
        retrievalEvidence?: RetrievalEvidence;
      }> = [];

      const renderNote = (note: Note, score: number, showRawRelated: boolean): string => {
        if (detail === "full") {
          return formatNote(note, score, showRawRelated);
        }
        const summary = extractProjectionSummary(note);
        return formatNoteBrief(note, {
          score,
          showRawRelated,
          summary,
          snippet: selectQuerySnippet(note.content, query, summary),
        });
      };

      // Determine how many top results get relationship expansion
      // Top 1 by default, top 3 if result count is small
      const recallRelationshipLimit = top.length <= 3 ? 3 : 1;

      for (const [index, candidate] of top.entries()) {
        const {
          id,
          score,
          vault,
          boosted,
          semanticScore,
          semanticRank,
          lexicalRank,
          graphRank,
          identifierRank,
          fullTextRank,
          canonicalExplanationScore,
          metadata,
          isCurrentProject,
        } = candidate;
        const finalScore = computeHybridScore(candidate);
        const note = await readCachedNote(vault, id);
        if (note) {
          const centrality = note.relatedTo?.length ?? 0;
          const filePath = `${vault.notesRelDir}/${id}.md`;
          const provenance = await getNoteProvenance(vault.git, filePath);
          const signalStrengthResult = await attempt("recall:signal-strength", async () => {
            const ss = computeSignalStrength({
              lifecycle: note.lifecycle,
              updatedAt: note.updatedAt,
              role: note.role,
              centrality,
            });
            return Number.isFinite(ss) ? ss : undefined;
          });
          const signalStrength = signalStrengthResult.ok ? signalStrengthResult.value : undefined;
          const confidence = computeConfidence(
            note.lifecycle,
            note.updatedAt,
            centrality,
            signalStrength,
          );
          let history:
            | Array<{
                commitHash: string;
                timestamp: string;
                message: string;
                summary?: string;
                stats?: {
                  additions: number;
                  deletions: number;
                  filesChanged: number;
                  changeType: "metadata-only change" | "minor edit" | "substantial update";
                };
              }>
            | undefined;

          let historySummary: string | undefined;

          if (mode === "temporal") {
            if (index < ctx.temporalHistoryNoteLimit) {
              const commits = await vault.git.getFileHistory(
                filePath,
                ctx.temporalHistoryCommitLimit,
              );
              const rawHistory = await Promise.all(
                commits.map(async (commit) => {
                  const stats = await vault.git.getCommitStats(filePath, commit.hash);
                  return buildTemporalHistoryEntry(commit, stats, verbose);
                }),
              );
              const enriched = enrichTemporalHistory(rawHistory);
              history = verbose
                ? enriched.interpretedHistory
                : enriched.interpretedHistory.map((entry) => ({ ...entry, stats: undefined }));
              historySummary = enriched.historySummary;
            }
          }

          // Add relationship preview for top N results (fail-soft)
          let relationships: RelationshipPreview | undefined;
          if (index < recallRelationshipLimit) {
            relationships = await getRelationshipPreview(
              note,
              ctx.vaultManager.allKnownVaults(project?.id),
              {
                activeProjectId: project?.id,
                sourceVaultPath: vault.storage.vaultPath,
                limit: 3,
              },
            );
          }

          const formattedHistory =
            mode === "temporal" && history !== undefined
              ? `\n\n${formatTemporalHistory(history)}`
              : "";
          const formattedRelationships =
            relationships !== undefined ? `\n\n${formatRelationshipPreview(relationships)}` : "";
          const provenanceLine =
            provenance || confidence
              ? `\n**confidence:** ${confidence ?? "medium"}${provenance?.recentlyChanged ? " | **recently changed**" : ""}${signalStrength !== undefined ? ` | signalStrength: ${signalStrength.toFixed(2)}` : ""}`
              : signalStrength !== undefined
                ? `\n**signalStrength:** ${signalStrength.toFixed(2)}`
                : "";
          const supersededRelations = (note.relatedTo ?? []).filter(
            (rel) => rel.type === "supersedes",
          );
          const retrievalEvidence: RetrievalEvidence | undefined =
            evidence === "compact"
              ? {
                  channels: [
                    semanticRank !== undefined ? "semantic" : undefined,
                    lexicalRank !== undefined ? "lexical" : undefined,
                    identifierRank !== undefined ? "identifier" : undefined,
                    fullTextRank !== undefined ? "full-text" : undefined,
                    graphRank !== undefined ? "graph-rank" : undefined,
                    canonicalExplanationScore !== undefined && canonicalExplanationScore > 0
                      ? "canonical"
                      : undefined,
                    temporalQueryHint ? "temporal-boost" : undefined,
                  ].filter(
                    (value): value is RetrievalEvidence["channels"][number] => value !== undefined,
                  ),
                  rankBand: toRecallRankBand(
                    semanticRank,
                    lexicalRank,
                    graphRank,
                    identifierRank,
                    fullTextRank,
                  ),
                  projectRelevant: isCurrentProject,
                  freshness: toRecallFreshness(note.updatedAt),
                  superseded: supersededRelations.length > 0,
                  supersededBy:
                    supersededRelations.length > 0 ? supersededRelations[0]?.id : undefined,
                  supersededCount:
                    supersededRelations.length > 0 ? supersededRelations.length : undefined,
                  scoreDecomposition: {
                    semanticScore:
                      semanticScore === undefined ? undefined : roundScore(semanticScore),
                    semanticRank,
                    lexicalRank,
                    graphRank,
                    identifierRank,
                    fullTextRank,
                    rrfScore: roundPrior(candidate.rrfScore ?? 0),
                    semanticConfidencePrior: roundPrior(candidate.semanticConfidencePrior ?? 0),
                    projectPrior: roundPrior(candidate.projectPrior ?? 0),
                    temporalPrior: roundPrior(candidate.temporalPrior ?? 0),
                    metadataPrior: roundPrior(candidate.metadataPrior ?? 0),
                    canonicalPrior: roundPrior(candidate.canonicalPrior ?? 0),
                    finalScore: roundPrior(candidate.finalScore ?? finalScore),
                  },
                }
              : undefined;
          const evidenceLine = retrievalEvidence
            ? `\n${formatRetrievalEvidenceHint(retrievalEvidence, metadata?.role)}`
            : "";
          // Suppress raw related IDs when enriched preview is shown to avoid duplication
          noteEntries.push({
            kind: "note",
            score: finalScore,
            sortKey: id,
            text: `${renderNote(note, score, relationships === undefined)}${provenanceLine}${evidenceLine}${formattedHistory}${formattedRelationships}`,
          });

          structuredResults.push({
            id,
            title: note.title,
            score: roundScore(score),
            boosted: roundScore(boosted),
            project: noteProjectRef(note),
            vault: storageLabel(vault),
            tags: note.tags,
            lifecycle: note.lifecycle,
            role: note.role,
            updatedAt: note.updatedAt,
            provenance,
            confidence,
            signalStrength: signalStrength === undefined ? undefined : roundScore(signalStrength),
            history,
            historySummary,
            relationships,
            retrievalEvidence,
          });

          if (project) {
            setSessionCachedNote(project.id, vault.storage.vaultPath, note);
            recordSessionNoteAccess(
              project.id,
              vault.storage.vaultPath,
              id,
              "recall",
              computeHybridScore({
                id,
                score,
                boosted,
                vault,
                isCurrentProject: note.project === project.id,
              }),
            );
          }
        }
      }

      // Fuse document chunks into the unified ranked list. Chunks get a prior
      // smaller than ATTACHMENT_BOOST so notes outrank them by default while
      // documents remain visible just below the notes; a dramatically stronger
      // chunk match can still rise above weak note matches.
      const chunkEntries: Array<{
        kind: "document-chunk";
        score: number;
        sortKey: string;
        text: string;
      }> = [];
      for (const dc of documentChunks) {
        const headingStr =
          dc.headingAncestry.length > 0
            ? dc.headingAncestry.map((h) => `${"#".repeat(h.depth)} ${h.text}`).join(" > ")
            : "(introduction)";
        chunkEntries.push({
          kind: "document-chunk",
          score: dc.score + DOCUMENT_CHUNK_PRIOR,
          sortKey: dc.chunkId,
          text:
            `- 📄 **${dc.sourcePath}** (document)\n` +
            `  heading: ${headingStr}\n` +
            `  ${dc.excerpt.slice(0, 150)}\n` +
            `  \`${dc.retrievalHandle}\``,
        });
      }

      type UnifiedEntry = (typeof noteEntries)[number] | (typeof chunkEntries)[number];
      const unified: UnifiedEntry[] = [...noteEntries, ...chunkEntries];
      unified.sort((a, b) => {
        const delta = b.score - a.score;
        if (Math.abs(delta) > 1e-9) return delta;
        // tie-break: notes rank above chunks by default
        if (a.kind !== b.kind) return a.kind === "note" ? -1 : 1;
        return a.sortKey.localeCompare(b.sortKey); // deterministic
      });
      const unifiedText = unified.map((e) => e.text).join("\n\n---\n\n");

      let diversity: RecallResult["diversity"] | undefined;
      let retrievalCoverage: RecallRetrievalCoverage | undefined;
      if (structuredResults.length > 0) {
        diversity = await computeRecallDiversity(structuredResults);
        if (project) {
          const { anchorIds, anchorLookup } = await identifyHighPriorityAnchors(vaults, project.id);
          const coverageResult = await computeRecallRetrievalCoverage(
            structuredResults.map((r) => r.id),
            anchorIds,
            anchorLookup,
          );
          if (coverageResult) {
            retrievalCoverage = coverageResult;
          }
        }
      }

      const diagnosticsParts: string[] = [];
      if (recallScopeNoteCount !== undefined) {
        diagnosticsParts.push(`scope notes: ${recallScopeNoteCount}`);
      }
      if (diversity) {
        diagnosticsParts.push(`themes: ${diversity.themeCount}`);
      }
      if (retrievalCoverage) {
        diagnosticsParts.push(
          `anchor coverage: ${retrievalCoverage.fraction.toFixed(2)} (${retrievalCoverage.anchorsInResults}/${retrievalCoverage.highPriorityAnchorsTotal})`,
        );
      }
      const diagnosticsLine =
        diagnosticsParts.length > 0 ? `\n${diagnosticsParts.join(" | ")}` : "";
      const hints = buildRecallHints(top);
      const hintLine = hints.length > 0 ? `\n${hints.join(" | ")}` : "";
      const noteIds = structuredResults.map((result) => `\`${result.id}\``);
      const getHint =
        detail === "brief" && noteIds.length > 0
          ? `\n\nFor full note content call \`get\` with ids: ${noteIds.join(", ")}`
          : "";
      const textContent = `${header}${diagnosticsLine}${gatingNoticeLine}${hintLine}\n\n${unifiedText}${getHint}${cwdHint}`;

      const structuredContent: RecallResult = {
        action: "recalled",
        query,
        scope: scope || "all",
        recallScopeNoteCount,
        suppressedGlobalCount,
        widenedScope: widenedScope || undefined,
        diversity,
        retrievalCoverage,
        results: structuredResults,
        documentChunks: documentChunks.length > 0 ? documentChunks : undefined,
      };

      console.error(`[recall:timing] ${(performance.now() - t0Recall).toFixed(1)}ms`);
      return {
        content: [{ type: "text", text: textContent }],
        structuredContent,
      };
    },
  );
}

const SCORE_DECIMALS = 1_000;
const PRIOR_DECIMALS = 10_000;
// Below this, the best semantic match is only loosely related to the query.
const WEAK_SEMANTIC_SCORE = 0.5;

function roundScore(value: number): number {
  return Math.round(value * SCORE_DECIMALS) / SCORE_DECIMALS;
}

// Priors are small (0.0025-0.05), so they keep one more digit than scores.
function roundPrior(value: number): number {
  return Math.round(value * PRIOR_DECIMALS) / PRIOR_DECIMALS;
}

function buildRecallHints(top: readonly ScoredRecallCandidate[]): string[] {
  const hints: string[] = [];
  const hasLexicalMatch = top.some((candidate) => candidate.lexicalRank !== undefined);
  const bestSemantic = Math.max(0, ...top.map((candidate) => candidate.semanticScore ?? 0));
  if (top.length > 0 && !hasLexicalMatch && bestSemantic < WEAK_SEMANTIC_SCORE) {
    hints.push("weak matches: try more specific terms or an exact identifier");
  }
  return hints;
}
