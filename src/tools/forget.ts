import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { requestProgress } from "../helpers/progress.js";
import type { ServerContext } from "../server-context.js";
import {
  EntityRefSchema,
  ForgetResultSchema,
  type ForgetResult,
  type MutationRetryContract,
} from "../structured-content.js";
import {
  projectParam,
  resolveProject,
  noteProjectRef,
  ensureBranchSynced,
  missingCwdHint,
} from "../helpers/project.js";
import { memoryId } from "../brands.js";
import type { Vault } from "../vault.js";
import {
  formatCommitBody,
  commitVaultWithProtection,
  checkVaultProtectedBranch,
} from "../helpers/git-commit.js";
import { protectedBranchDecision, readProtectedBranchConsentState } from "../helpers/mrtr.js";
import {
  buildMutationRetryContract,
  formatRetrySummary,
  pushAfterMutation,
} from "../helpers/persistence.js";
import {
  findVaultsReferencingNoteIds,
  removeRelationshipsToNoteIds,
  resolveVaultProjectId,
  addVaultChange,
  storageLabel,
  attachedVaultErrorMessage,
  ensureAttachmentsLoaded,
} from "../helpers/vault.js";
import { invalidateActiveProjectCache } from "../cache.js";
import { guardAgainstDocumentSourceMutation } from "../mutation-guard.js";
import { queuedMutation } from "../helpers/mutation-queue.js";

export function registerForgetTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "forget",
    {
      title: "Forget",
      description:
        "Delete an existing memory by id and clean up dangling relationships.\n\n" +
        "Use this when:\n" +
        "- A memory should be removed entirely\n" +
        "- A note is obsolete and should not remain searchable\n\n" +
        "Do not use this when:\n" +
        "- The note should stay but move to another vault; use `move_memory`\n" +
        "- The note should be replaced or merged; use `consolidate`\n\n" +
        "Returns: deleted id/title, relationship cleanup details.\n\n" +
        "Writable attachments: can delete notes in writable attached vaults.\n\n" +
        "[mutating: deletes note, cleans relationships, git commits, may push]\n\n" +
        "Typical next step:\n" +
        "- Use `recall` or `list` to confirm the remaining memory set is clean.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        id: EntityRefSchema.describe(
          "Exact memory id, or a document/chunk handle (doc:... / chunk:...). Document entities are read-only and rejected. Use an id returned by `recall`, `list`, `recent_memories`, or `where_is`.",
        ),
        cwd: projectParam,
        allowProtectedBranch: z
          .boolean()
          .optional()
          .describe(
            "One-time override for protected branch checks. " +
              "When true, forget can commit on a protected branch without changing project policy.",
          ),
      }),
      outputSchema: ForgetResultSchema,
    },
    queuedMutation(
      async ({ id, cwd, allowProtectedBranch: allowProtectedBranchArg = false }, requestCtx) => {
        const branchConsent = readProtectedBranchConsentState(requestCtx);
        const allowProtectedBranch = allowProtectedBranchArg || branchConsent === "granted";
        await ensureBranchSynced(ctx, cwd, requestProgress(requestCtx));
        guardAgainstDocumentSourceMutation(id, "forget");
        const project = await resolveProject(ctx, cwd);
        const projectId = project?.id;
        if (projectId) await ensureAttachmentsLoaded(ctx, projectId);

        const found = await ctx.vaultManager.findNote(id, cwd, { mutable: true, projectId });
        if (!found) {
          const foundAny = await ctx.vaultManager.findNote(id, cwd, { mutable: false, projectId });
          if (foundAny) {
            return {
              content: [{ type: "text", text: attachedVaultErrorMessage(id, foundAny.vault) }],
              isError: true,
            };
          }
          return {
            content: [
              { type: "text", text: `No memory found with id '${id}'${missingCwdHint(cwd)}` },
            ],
            isError: true,
          };
        }

        const { note, vault: noteVault } = found;

        // Relationship cleanup rewrites notes in every referencing vault, so each needs the consent check.
        const noteProjectId = note.project ?? undefined;
        const projectIdByVault = new Map<Vault, string | undefined>([[noteVault, noteProjectId]]);
        for (const vault of await findVaultsReferencingNoteIds(ctx, [id])) {
          if (!projectIdByVault.has(vault)) {
            projectIdByVault.set(vault, await resolveVaultProjectId(ctx, vault, noteProjectId));
          }
        }
        for (const [vault, vaultProjectId] of projectIdByVault) {
          const protectedBranchCheck = await checkVaultProtectedBranch({
            ctx,
            vault,
            allowProtectedBranch,
            toolName: "forget",
            noteProjectId: vaultProjectId,
          });
          if (protectedBranchCheck.blocked) {
            if (branchConsent === "denied") {
              return {
                content: [{ type: "text", text: protectedBranchCheck.message }],
                isError: true,
              };
            }
            return protectedBranchDecision(requestCtx, protectedBranchCheck);
          }
        }

        const deleted = await noteVault.storage.deleteNote(memoryId(id));
        if (!deleted) {
          return {
            content: [
              {
                type: "text",
                text: `Failed to delete note '${id}' from ${storageLabel(noteVault)}`,
              },
            ],
            isError: true,
          };
        }

        // Clean up dangling references grouped by vault so we make one commit per vault
        const vaultChanges = await removeRelationshipsToNoteIds(ctx, [id]);

        // Always include the deleted note's path (git add on a deleted file stages the removal)
        addVaultChange(vaultChanges, noteVault, ctx.vaultManager.noteRelPath(noteVault, id));

        let retry: MutationRetryContract | undefined;
        for (const [v, files] of vaultChanges) {
          const isPrimaryVault = v === noteVault;
          const summary = isPrimaryVault
            ? `Deleted note and cleaned up ${files.length - 1} reference(s)`
            : "Cleaned up dangling reference";
          const commitBody = formatCommitBody({
            summary,
            noteId: id,
            noteTitle: note.title,
            projectName: note.projectName,
          });
          const commitMessage = `forget: ${note.title}`;
          const commitStatus = await commitVaultWithProtection({
            ctx,
            vault: v,
            commitMessage,
            files,
            commitBody,
            allowProtectedBranch,
            toolName: "forget",
            noteProjectId: projectIdByVault.get(v),
          });
          if (!retry) {
            retry = buildMutationRetryContract({
              commit: commitStatus,
              commitMessage,
              commitBody,
              files,
              cwd,
              vault: v,
              mutationApplied: true,
            });
          }
          if (commitStatus.status === "committed") {
            await pushAfterMutation(ctx, v);
          }
        }

        const structuredContent: ForgetResult = {
          action: "forgotten",
          id,
          title: note.title,
          project: noteProjectRef(note),
          relationshipsCleaned:
            vaultChanges.size > 0
              ? Array.from(vaultChanges.values()).reduce((sum, files) => sum + files.length - 1, 0)
              : 0,
          vaultsModified: Array.from(vaultChanges.keys()).map((v) => storageLabel(v)),
          retry,
        };

        const retrySummary = formatRetrySummary(retry);
        invalidateActiveProjectCache();
        return {
          content: [
            {
              type: "text",
              text: `Forgotten '${id}' (${note.title})${retrySummary ? `\n${retrySummary}` : ""}`,
            },
          ],
          structuredContent,
        };
      },
    ),
  );
}
