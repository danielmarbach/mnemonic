import { performance } from "perf_hooks";
import type { Note, NoteMetadata, EmbeddingRecord } from "./storage.js";
import type { NoteProjection } from "./structured-content.js";
import type { Vault } from "./vault.js";
import { attempt, debugLog } from "./error-utils.js";

// ── Types ──────────────────────────────────────────────────────────────────────

interface VaultCache {
  notesById: Map<string, NoteMetadata>;
  noteList: NoteMetadata[];
  embeddings: EmbeddingRecord[];
}

interface SessionAccessRecord {
  noteId: string;
  vaultPath: string;
  accessedAt: string;
  accessKind: "get" | "recall" | "summary";
  score?: number;
}

interface ProjectionTokenCacheEntry {
  projectionText: string;
  tokens: string[];
}

export interface SessionProjectCache {
  projectId: string;
  /** Per-vault caches keyed by vaultPath. Built lazily per vault on first access. */
  vaultCaches: Map<string, VaultCache>;
  /** Projection cache shared across all cached vaults for this project. */
  projectionsById: Map<string, NoteProjection>;
  /** Tokenized projection text snapshots keyed by vaultPath::noteId. */
  projectionTokensByKey: Map<string, ProjectionTokenCacheEntry>;
  /** Recently inspected notes in the current MCP session. */
  recentAccesses: SessionAccessRecord[];
  /** Snapshots of recently inspected notes that survive cache invalidation. */
  recentNotesByKey: Map<string, NoteMetadata>;
  /** ISO timestamp of when this cache entry was first created. */
  lastBuiltAt: string;
}

interface SessionCaches {
  activeProject?: SessionProjectCache;
}

// ── Module-level singleton ─────────────────────────────────────────────────────

const sessionCaches: SessionCaches = {};

// ── Internal helpers ───────────────────────────────────────────────────────────

function ensureActiveProjectCache(projectId: string): SessionProjectCache {
  const current = sessionCaches.activeProject;
  if (current?.projectId === projectId) {
    return current;
  }
  // Different project (or first use): create fresh cache
  if (current) {
    debugLog("cache:invalidate", `switching project from=${current.projectId} to=${projectId}`);
  }
  const fresh: SessionProjectCache = {
    projectId,
    vaultCaches: new Map(),
    projectionsById: new Map(),
    projectionTokensByKey: new Map(),
    recentAccesses: [],
    recentNotesByKey: new Map(),
    lastBuiltAt: new Date().toISOString(),
  };
  sessionCaches.activeProject = fresh;
  return fresh;
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Discard the entire active project cache.
 *
 * Call this after any mutation that modifies notes, embeddings, or relationships
 * so the next read rebuilds from storage. Safe to call when no cache exists (no-op).
 */
export function invalidateActiveProjectCache(): void {
  if (sessionCaches.activeProject) {
    debugLog("cache:invalidate", `project=${sessionCaches.activeProject.projectId}`);
    sessionCaches.activeProject = {
      projectId: sessionCaches.activeProject.projectId,
      vaultCaches: new Map(),
      projectionsById: new Map(),
      projectionTokensByKey: new Map(),
      recentAccesses: sessionCaches.activeProject.recentAccesses,
      recentNotesByKey: sessionCaches.activeProject.recentNotesByKey,
      lastBuiltAt: new Date().toISOString(),
    };
  }
}

// Recent accesses survive invalidation, so notes that left a vault must be dropped explicitly.
export function evictRecentSessionNotes(noteIds: readonly string[]): void {
  const cache = sessionCaches.activeProject;
  if (!cache || noteIds.length === 0) return;
  const evicted = new Set(noteIds);
  cache.recentAccesses = cache.recentAccesses.filter((entry) => !evicted.has(entry.noteId));
  for (const [key, note] of cache.recentNotesByKey) {
    if (evicted.has(note.id)) {
      cache.recentNotesByKey.delete(key);
    }
  }
}

// Only replaces an existing snapshot: an update is not an access.
export function refreshRecentSessionNote(projectId: string, vaultPath: string, note: Note): void {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) return;
  const key = `${vaultPath}::${note.id}`;
  if (cache.recentNotesByKey.has(key)) {
    cache.recentNotesByKey.set(key, note);
  }
}

/**
 * Return the active project cache for the given projectId without triggering a build.
 * Returns undefined when no cache exists or the cached project is different.
 */
export function getActiveProjectCache(projectId: string): SessionProjectCache | undefined {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) return undefined;
  if (cache.vaultCaches.size === 0 && cache.projectionsById.size === 0) {
    return undefined;
  }
  return cache;
}

/**
 * Get the full note list for a vault from the session cache, building it lazily if needed.
 *
 * When the vault cache is first built, notes AND embeddings are loaded together so
 * both are available for subsequent calls at no extra I/O cost.
 *
 * Fail-soft: returns `undefined` on error. Callers must fall back to direct storage access.
 */
export async function getOrBuildVaultNoteList(
  projectId: string,
  vault: Vault,
): Promise<NoteMetadata[] | undefined> {
  const vaultPath = vault.storage.vaultPath;
  const cache = ensureActiveProjectCache(projectId);

  const existing = cache.vaultCaches.get(vaultPath);
  if (existing) {
    debugLog(
      "cache:hit",
      `project=${projectId} vault=${vaultPath} notes=${existing.noteList.length}`,
    );
    return existing.noteList;
  }

  debugLog("cache:miss", `project=${projectId} vault=${vaultPath}`);
  const result = await attempt("cache:build", async () => {
    const t0 = performance.now();
    // Note list is metadata-only (frontmatter; no content field). Callers that
    // need full note bodies fall through to a full `readNote` on demand.
    const [noteList, embeddings] = await Promise.all([
      vault.storage.listNotesMetadata(),
      vault.storage.listEmbeddings(),
    ]);
    const notesById = new Map<string, NoteMetadata>(noteList.map((n) => [n.id, n]));
    cache.vaultCaches.set(vaultPath, { notesById, noteList, embeddings });
    const ms = (performance.now() - t0).toFixed(1);
    debugLog(
      "cache:build",
      `project=${projectId} vault=${vaultPath} notes=${noteList.length} embeddings=${embeddings.length} time=${ms}ms`,
    );
    return noteList;
  });
  if (!result.ok) {
    return undefined;
  }
  return result.value;
}

/**
 * Get the embeddings list for a vault from the session cache, building it lazily if needed.
 *
 * When the vault cache is first built, notes AND embeddings are loaded together so
 * both are available for subsequent calls at no extra I/O cost.
 *
 * Fail-soft: returns `undefined` on error. Callers must fall back to direct storage access.
 */
export async function getOrBuildVaultEmbeddings(
  projectId: string,
  vault: Vault,
): Promise<EmbeddingRecord[] | undefined> {
  const vaultPath = vault.storage.vaultPath;
  const cache = ensureActiveProjectCache(projectId);

  const existing = cache.vaultCaches.get(vaultPath);
  if (existing) {
    debugLog(
      "cache:hit",
      `project=${projectId} vault=${vaultPath} embeddings=${existing.embeddings.length}`,
    );
    return existing.embeddings;
  }

  debugLog("cache:miss", `project=${projectId} vault=${vaultPath}`);
  const result = await attempt("cache:build", async () => {
    const t0 = performance.now();
    // Note list is metadata-only (frontmatter; no content field). Callers that
    // need full note bodies fall through to a full `readNote` on demand.
    const [noteList, embeddings] = await Promise.all([
      vault.storage.listNotesMetadata(),
      vault.storage.listEmbeddings(),
    ]);
    const notesById = new Map<string, NoteMetadata>(noteList.map((n) => [n.id, n]));
    cache.vaultCaches.set(vaultPath, { notesById, noteList, embeddings });
    const ms = (performance.now() - t0).toFixed(1);
    debugLog(
      "cache:build",
      `project=${projectId} vault=${vaultPath} notes=${noteList.length} embeddings=${embeddings.length} time=${ms}ms`,
    );
    return embeddings;
  });
  if (!result.ok) {
    return undefined;
  }
  return result.value;
}

/**
 * Look up a single note from an already-built vault cache.
 * Returns `undefined` when the vault cache has not been built yet or the note is not found.
 * Does NOT trigger a cache build — callers should use `getOrBuildVaultNoteList` or
 * `getOrBuildVaultEmbeddings` to ensure the vault cache is warm first.
 */
export function getSessionCachedNote(
  projectId: string,
  vaultPath: string,
  noteId: string,
): NoteMetadata | undefined {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) return undefined;
  return cache.vaultCaches.get(vaultPath)?.notesById.get(noteId);
}

/**
 * Retrieve a cached projection for a note.
 * Returns `undefined` when no cache or projection exists.
 */
export function getSessionCachedProjection(
  projectId: string,
  vaultPath: string,
  noteId: string,
): NoteProjection | undefined {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) return undefined;
  return cache.projectionsById.get(`${vaultPath}::${noteId}`);
}

export function setSessionCachedNote(projectId: string, vaultPath: string, note: Note): void {
  const cache = ensureActiveProjectCache(projectId);
  cache.recentNotesByKey.set(`${vaultPath}::${note.id}`, note);
  const existing = cache.vaultCaches.get(vaultPath);
  if (existing) {
    const had = existing.notesById.has(note.id);
    existing.notesById.set(note.id, note);
    if (!had) {
      existing.noteList.push(note);
    }
    return;
  }

  cache.vaultCaches.set(vaultPath, {
    notesById: new Map<string, NoteMetadata>([[note.id, note]]),
    noteList: [note],
    embeddings: [],
  });
}

/**
 * Merge freshly (re)built embeddings into the vault's cached embedding snapshot.
 *
 * `embedMissingNotes` writes new embeddings to disk; the in-memory snapshot must
 * reflect them or the current recall would exclude them and later recalls would
 * re-detect them as missing and re-embed. Upserts by id, preserving the existing
 * snapshot as the base so pre-existing embeddings are kept.
 *
 * When no complete vault cache exists yet, this is a no-op. Creating a partial
 * cache with empty note collections here would make later cache reads interpret
 * it as a valid empty corpus, so we defer to normal cache construction (via
 * `getOrBuildVaultNoteList` / `getOrBuildVaultEmbeddings`).
 */
export function setSessionCachedEmbeddings(
  projectId: string,
  vaultPath: string,
  records: EmbeddingRecord[],
): void {
  const cache = ensureActiveProjectCache(projectId);
  const existing = cache.vaultCaches.get(vaultPath);
  if (!existing) {
    return;
  }
  const byId = new Map(existing.embeddings.map((e) => [e.id, e]));
  for (const record of records) {
    byId.set(record.id, record);
  }
  // Workers append rebuilt embeddings in completion order, so the merge is
  // nondeterministic. Sort by id to preserve deterministic ranking for score ties.
  existing.embeddings = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function getRecentSessionAccessNote(
  projectId: string,
  vaultPath: string,
  noteId: string,
): NoteMetadata | undefined {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) {
    return undefined;
  }

  return cache.recentNotesByKey.get(`${vaultPath}::${noteId}`);
}

/**
 * Store a projection in the session cache.
 * No-op when no active cache exists for this project.
 */
export function setSessionCachedProjection(
  projectId: string,
  vaultPath: string,
  noteId: string,
  projection: NoteProjection,
): void {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) return;
  cache.projectionsById.set(`${vaultPath}::${noteId}`, projection);
}

function projectionTokenKey(vaultPath: string, noteId: string): string {
  return `${vaultPath}::${noteId}`;
}

export function getSessionCachedProjectionTokens(
  projectId: string,
  vaultPath: string,
  noteId: string,
  projectionText: string,
): string[] | undefined {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) return undefined;
  const cached = cache.projectionTokensByKey.get(projectionTokenKey(vaultPath, noteId));
  if (!cached) return undefined;
  return cached.projectionText === projectionText ? cached.tokens : undefined;
}

export function setSessionCachedProjectionTokens(
  projectId: string,
  vaultPath: string,
  noteId: string,
  projectionText: string,
  tokens: string[],
): void {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) return;
  cache.projectionTokensByKey.set(projectionTokenKey(vaultPath, noteId), {
    projectionText,
    tokens,
  });
}

export function recordSessionNoteAccess(
  projectId: string,
  vaultPath: string,
  noteId: string,
  accessKind: "get" | "recall" | "summary",
  score?: number,
): void {
  const cache = ensureActiveProjectCache(projectId);

  cache.recentAccesses = cache.recentAccesses
    .filter((entry) => !(entry.noteId === noteId && entry.vaultPath === vaultPath))
    .concat({ noteId, vaultPath, accessedAt: new Date().toISOString(), accessKind, score })
    .slice(-25);
}

export function getRecentSessionNoteAccesses(projectId: string): Array<{
  noteId: string;
  vaultPath: string;
  accessedAt: string;
  accessKind: "get" | "recall" | "summary";
  score?: number;
}> {
  const cache = sessionCaches.activeProject;
  if (!cache || cache.projectId !== projectId) {
    return [];
  }

  return [...cache.recentAccesses].reverse();
}
