import path from "node:path";
import type { Note, NoteMetadata, NoteLifecycle, NoteRole } from "../storage.js";
import { hasNoteContent } from "../storage.js";
import { mapWithConcurrency } from "../concurrency.js";
import type { ServerContext } from "../server-context.js";
import type { Vault } from "../vault.js";
import type { PersistenceStatus } from "../structured-content.js";
import { evictRecentSessionNotes, getOrBuildVaultNoteList } from "../cache.js";
import { resolveProject } from "./project.js";
import {
  formatCommitBody,
  commitVaultWithProtection,
  checkVaultProtectedBranch,
} from "./git-commit.js";
import {
  pushAfterMutation,
  buildMutationRetryContract,
  buildPersistenceStatus,
} from "./persistence.js";
import { ProtectedBranchError } from "../domain-errors.js";
import { filterRelationships } from "../consolidate.js";
import { summarizePreview } from "../project-introspection.js";

export type SearchScope = "project" | "global" | "all";
export type StorageScope = "project-vault" | "main-vault" | "any" | "attached";

export type NoteEntry = {
  note: NoteMetadata;
  vault: Vault;
};

export function storageLabel(vault: Vault): string {
  if (vault.provenance === "main") return "main-vault";
  if (vault.provenance === "project-local") {
    if (vault.vaultFolderName === ".mnemonic") return "project-vault";
    return `sub-vault:${vault.vaultFolderName}`;
  }
  const ref = vault.attachmentRef;
  if (!ref) return `attached:unknown/${vault.vaultFolderName}`;
  return `attached:${ref.projectSlug}/${vault.vaultFolderName}`;
}

export function vaultMatchesStorageScope(vault: Vault, storedIn: StorageScope): boolean {
  if (storedIn === "any") return true;
  if (storedIn === "main-vault") return vault.provenance === "main";
  if (storedIn === "attached") return vault.provenance === "project-attached";
  // "project-vault" matches only project-local vaults (not attached)
  return vault.provenance === "project-local";
}

export function attachedVaultErrorMessage(id: string, vault: Vault): string {
  const label = storageLabel(vault);
  if (vault.writable) {
    return `Memory '${id}' is in an attached vault (${label}) that is not currently mutable. This may be due to a protected branch or access restriction.`;
  }
  return `Memory '${id}' is in an attached vault (${label}) and cannot be modified. Attached vaults are read-only.`;
}

export async function collectVisibleNotes(
  ctx: ServerContext,
  cwd?: string,
  scope: SearchScope = "all",
  tags?: string[],
  storedIn: StorageScope = "any",
  sessionProjectId?: string,
): Promise<{ project: Awaited<ReturnType<typeof resolveProject>>; entries: NoteEntry[] }> {
  const project = await resolveProject(ctx, cwd);
  const projectId = project?.id;
  const vaults = await ctx.vaultManager.searchOrder(cwd, projectId);

  let filterProject: string | null | undefined = undefined;
  if (scope === "project" && project) filterProject = project.id;
  else if (scope === "global") filterProject = null;

  const seen = new Set<string>();
  const entries: NoteEntry[] = [];

  for (const vault of vaults) {
    // Global scope searches only the main vault; all notes in the main vault
    // are returned regardless of project field (a project tag on a main-vault
    // note is metadata, not a storage-location indicator).
    if (scope === "global" && vault.provenance !== "main") continue;

    const includeAllForScope =
      vault.provenance === "project-attached" &&
      filterProject !== null &&
      filterProject !== undefined;
    // For global scope in the main vault, don't filter by project field.
    const effectiveFilter =
      scope === "global" && vault.provenance === "main"
        ? undefined
        : includeAllForScope
          ? undefined
          : filterProject;

    let rawNotes: NoteMetadata[];
    if (sessionProjectId) {
      const cached = await getOrBuildVaultNoteList(sessionProjectId, vault);
      if (cached !== undefined) {
        rawNotes =
          effectiveFilter !== undefined
            ? cached.filter((n) =>
                effectiveFilter === null ? !n.project : n.project === effectiveFilter,
              )
            : cached;
      } else {
        rawNotes = await vault.storage.listNotes(
          effectiveFilter !== undefined ? { project: effectiveFilter } : undefined,
        );
      }
    } else {
      rawNotes = await vault.storage.listNotes(
        effectiveFilter !== undefined ? { project: effectiveFilter } : undefined,
      );
    }
    for (const note of rawNotes) {
      const key = `${note.id}::${vault.storage.vaultPath}`;
      if (seen.has(key)) {
        continue;
      }
      if (tags && tags.length > 0) {
        const noteTags = new Set(note.tags);
        if (!tags.every((tag) => noteTags.has(tag))) {
          continue;
        }
      }
      if (storedIn !== "any" && !vaultMatchesStorageScope(vault, storedIn)) {
        continue;
      }
      seen.add(key);
      entries.push({ note, vault });
    }
  }

  entries.sort((a, b) => {
    const aRank = project && a.note.project === project.id ? 0 : a.note.project ? 1 : 2;
    const bRank = project && b.note.project === project.id ? 0 : b.note.project ? 1 : 2;
    return (
      aRank - bRank ||
      a.note.title.localeCompare(b.note.title) ||
      a.note.id.localeCompare(b.note.id)
    );
  });

  return { project, entries };
}

export function formatListEntry(
  entry: NoteEntry,
  options: {
    includeRelations?: boolean;
    includePreview?: boolean;
    includeStorage?: boolean;
    includeUpdated?: boolean;
  } = {},
): string {
  const { note, vault } = entry;
  const proj = note.project ? `[${note.projectName ?? note.project}]` : "[global]";
  const extras: string[] = [];
  if (note.tags.length > 0) extras.push(note.tags.join(", "));
  extras.push(`lifecycle: ${note.lifecycle}`);
  if (note.role) extras.push(`role: ${note.role}`);
  if (options.includeStorage) extras.push(`stored: ${storageLabel(vault)}`);
  if (options.includeUpdated) extras.push(`updated: ${note.updatedAt}`);
  const lines = [
    `- **${note.title}** \`${note.id}\` ${proj}${extras.length > 0 ? ` — ${extras.join(" | ")}` : ""}`,
  ];
  if (options.includeRelations && note.relatedTo && note.relatedTo.length > 0) {
    lines.push(`  related: ${note.relatedTo.map((rel) => `${rel.id} (${rel.type})`).join(", ")}`);
  }
  if (options.includePreview) {
    const content = hasNoteContent(note) ? note.content : "";
    lines.push(`  preview: ${summarizePreview(content)}`);
  }
  return lines.join("\n");
}

export async function formatProjectPolicyLine(
  ctx: ServerContext,
  projectId?: string,
): Promise<string> {
  if (!projectId) {
    return "Policy: none";
  }
  const policy = await ctx.configStore.getProjectPolicy(projectId);
  if (!policy) {
    return "Policy: none (writes follow normal routing)";
  }
  return `Policy: default write scope ${policy.defaultScope ?? "unset (normal routing)"} (updated ${policy.updatedAt})`;
}

export const ROLE_LIFECYCLE_DEFAULTS = {
  research: "temporary",
  plan: "temporary",
  review: "temporary",
  context: "temporary",
  decision: "permanent",
  summary: "permanent",
  reference: "permanent",
} as const satisfies Record<NoteRole, NoteLifecycle>;

export async function ensureAttachmentsLoaded(
  ctx: ServerContext,
  projectId: string,
): Promise<void> {
  const existing = ctx.vaultManager.getAttachmentsForProject(projectId);
  if (existing.length > 0) return;

  const configs = await ctx.configStore.getProjectAttachments(projectId);
  if (configs.length === 0) return;

  ctx.vaultManager.setAttachmentConfigs(projectId, configs);
  await ctx.vaultManager.loadAttachmentsForProject(projectId);
}

export function projectNotFoundResponse(cwd: string) {
  return {
    content: [{ type: "text" as const, text: `Could not detect a project for: ${cwd}` }],
    isError: true as const,
  };
}

export async function moveNoteBetweenVaults(
  ctx: ServerContext,
  found: { note: Note; vault: Vault },
  targetVault: Vault,
  noteToWrite?: Note,
  cwd?: string,
  allowProtectedBranch: boolean = false,
  targetProjectId?: string,
): Promise<{ note: Note; persistence: PersistenceStatus }> {
  const { note, vault: sourceVault } = found;
  const finalNote = noteToWrite ?? note;
  const embedding = await sourceVault.storage.readEmbedding(note.id);
  const sourceProjectId = note.project ?? undefined;
  const targetNoteProjectId =
    targetVault.provenance === "project-local" ? (targetProjectId ?? note.project) : undefined;

  const preChecks = await Promise.all([
    checkVaultProtectedBranch({
      ctx,
      vault: sourceVault,
      allowProtectedBranch,
      toolName: "move_memory",
      noteProjectId: sourceProjectId,
    }),
    checkVaultProtectedBranch({
      ctx,
      vault: targetVault,
      allowProtectedBranch,
      toolName: "move_memory",
      noteProjectId: targetNoteProjectId,
    }),
  ]);

  for (const check of preChecks) {
    if (check.blocked) {
      throw new ProtectedBranchError(check.message ?? undefined);
    }
  }

  await targetVault.storage.writeNote(finalNote);
  if (embedding) {
    await targetVault.storage.writeEmbedding(embedding);
  }

  await sourceVault.storage.deleteNote(note.id);
  evictRecentSessionNotes([note.id]);

  const sourceVaultLabel = storageLabel(sourceVault);
  const targetVaultLabel = storageLabel(targetVault);

  const targetAttempt = {
    vault: targetVault,
    commitMessage: `move: ${finalNote.title}`,
    commitBody: formatCommitBody({
      summary: `Moved from ${sourceVaultLabel} to ${targetVaultLabel}`,
      noteId: finalNote.id,
      noteTitle: finalNote.title,
      projectName: finalNote.projectName,
    }),
    files: [ctx.vaultManager.noteRelPath(targetVault, finalNote.id)],
  };
  const targetCommit = await commitVaultWithProtection({
    ctx,
    vault: targetVault,
    commitMessage: targetAttempt.commitMessage,
    files: targetAttempt.files,
    commitBody: targetAttempt.commitBody,
    allowProtectedBranch,
    toolName: "move_memory",
    noteProjectId: targetNoteProjectId,
  });

  const sourceAttempt = {
    vault: sourceVault,
    commitMessage: `move: ${finalNote.title}`,
    commitBody: formatCommitBody({
      summary: `Moved to ${targetVaultLabel}`,
      noteId: finalNote.id,
      noteTitle: finalNote.title,
      projectName: finalNote.projectName,
    }),
    files: [ctx.vaultManager.noteRelPath(sourceVault, finalNote.id)],
  };
  const sourceCommit = await commitVaultWithProtection({
    ctx,
    vault: sourceVault,
    commitMessage: sourceAttempt.commitMessage,
    files: sourceAttempt.files,
    commitBody: sourceAttempt.commitBody,
    allowProtectedBranch,
    toolName: "move_memory",
    noteProjectId: sourceProjectId,
  });

  const targetPush =
    targetCommit.status === "committed"
      ? await pushAfterMutation(ctx, targetVault)
      : { status: "skipped" as const, reason: "commit-failed" as const };
  if (sourceVault !== targetVault && sourceCommit.status === "committed") {
    await pushAfterMutation(ctx, sourceVault);
  }

  const sourceCommitFailed = targetCommit.status !== "failed" && sourceCommit.status === "failed";
  const reported = sourceCommitFailed
    ? { ...sourceAttempt, commit: sourceCommit }
    : { ...targetAttempt, commit: targetCommit };
  const reportedPush = sourceCommitFailed
    ? { status: "skipped" as const, reason: "commit-failed" as const }
    : targetPush;
  const retry = buildMutationRetryContract({
    commit: reported.commit,
    commitMessage: reported.commitMessage,
    commitBody: reported.commitBody,
    files: reported.files,
    cwd,
    vault: reported.vault,
    mutationApplied: true,
  });

  return {
    note: finalNote,
    persistence: buildPersistenceStatus({
      storage: targetVault.storage,
      id: finalNote.id,
      embedding: embedding
        ? { status: "written" }
        : { status: "skipped", reason: "no-source-embedding" },
      commit: reported.commit,
      push: reportedPush,
      commitMessage: reported.commitMessage,
      commitBody: reported.commitBody,
      retry,
    }),
  };
}

/**
 * Bound on concurrent note rewrites while cleaning up relationships across
 * every mutable vault. The cap IS the file-descriptor bound: at most N
 * `writeNote` calls in flight instead of one per stale relationship.
 */
const RELATIONSHIP_CLEANUP_CONCURRENCY = 32;

/** Every mutable vault whose notes `removeRelationshipsToNoteIds` would rewrite for these ids. */
export async function findVaultsReferencingNoteIds(
  ctx: ServerContext,
  noteIds: Iterable<string>,
): Promise<Vault[]> {
  const ids = new Set(noteIds);
  const referencing: Vault[] = [];
  for (const vault of ctx.vaultManager.allKnownVaultsMutable()) {
    const notes = await vault.storage.listNotes();
    if (notes.some((note) => filterRelationships(note.relatedTo, ids) !== note.relatedTo)) {
      referencing.push(vault);
    }
  }
  return referencing;
}

/** The project id `commitVaultWithProtection` must use for this vault, so pre-check and commit agree. */
export async function resolveVaultProjectId(
  ctx: ServerContext,
  vault: Vault,
  fallbackProjectId: string | undefined,
): Promise<string | undefined> {
  if (vault.provenance !== "project-local") return fallbackProjectId;
  const project = await resolveProject(ctx, path.resolve(vault.storage.vaultPath, ".."));
  return project?.id ?? fallbackProjectId;
}

export async function removeRelationshipsToNoteIds(
  ctx: ServerContext,
  noteIds: string[],
): Promise<Map<Vault, string[]>> {
  evictRecentSessionNotes(noteIds);
  const vaultChanges = new Map<Vault, string[]>();

  // Collect every (vault, note) pair first (each `listNotes` is itself bounded
  // internally), then rewrite only the notes whose `relatedTo` actually
  // changes. Each rewrite returns its vault + relPath; `vaultChanges` is
  // populated post-loop so no shared structure is mutated from inside the
  // bounded worker pool (nondeterministic completion order otherwise).
  const candidates: Array<{ vault: Vault; note: Note }> = [];
  for (const vault of ctx.vaultManager.allKnownVaultsMutable()) {
    const notes = await vault.storage.listNotes();
    for (const note of notes) {
      candidates.push({ vault, note });
    }
  }

  const changes = await mapWithConcurrency(
    candidates,
    RELATIONSHIP_CLEANUP_CONCURRENCY,
    async ({ vault, note }) => {
      const filtered = filterRelationships(note.relatedTo, noteIds);
      if (filtered === note.relatedTo) {
        return null;
      }

      await vault.storage.writeNote({
        ...note,
        relatedTo: filtered,
      });
      return { vault, relPath: ctx.vaultManager.noteRelPath(vault, note.id) };
    },
  );

  for (const change of changes) {
    if (change !== null) {
      addVaultChange(vaultChanges, change.vault, change.relPath);
    }
  }

  return vaultChanges;
}

export function addVaultChange(
  vaultChanges: Map<Vault, string[]>,
  vault: Vault,
  file: string,
): void {
  const files = vaultChanges.get(vault) ?? [];
  if (!files.includes(file)) {
    files.push(file);
    vaultChanges.set(vault, files);
  }
}
