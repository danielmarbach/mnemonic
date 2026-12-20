import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { requestProgress } from "../helpers/progress.js";
import type { ServerContext } from "../server-context.js";
import { projectParam, ensureBranchSynced, resolveProject } from "../helpers/project.js";
import { isoDateString } from "../brands.js";
import { attachedVaultErrorMessage, ensureAttachmentsLoaded } from "../helpers/vault.js";
import type { Vault } from "../vault.js";
import {
  RelateResultSchema,
  type RelateResult,
  type MutationRetryContract,
} from "../structured-content.js";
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
import { invalidateActiveProjectCache } from "../cache.js";
import { guardIdsAgainstDocumentSourceMutation } from "../mutation-guard.js";
import path from "path";
import { queuedMutation } from "../helpers/mutation-queue.js";

export function registerUnrelateTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "unrelate",
    {
      title: "Remove Relationship",
      description:
        "Remove a relationship between two memories.\n\n" +
        "Use this when:\n" +
        "- A previously created relationship is no longer accurate\n" +
        "- Two notes should remain independent\n\n" +
        "Do not use this when:\n" +
        "- You are adding a new connection; use `relate`\n\n" +
        "Returns: both ids, removed relationship details.\n\n" +
        "Writable attachments: can unrelate notes in writable attached vaults.\n\n" +
        "[mutating: modifies both notes, git commits, may push]\n\n" +
        "Typical next step:\n" +
        "- Use `get` to verify both notes now stand on their own.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        fromId: z.string().describe("Source memory id"),
        toId: z.string().describe("Target memory id"),
        bidirectional: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Remove relationship in both directions (default: true). Accepted for compatibility; the edge is removed from whichever note carries it.",
          ),
        cwd: projectParam,
        allowProtectedBranch: z
          .boolean()
          .optional()
          .describe(
            "One-time override for protected branch checks. " +
              "When true, unrelate can commit on a protected branch without changing project policy.",
          ),
      }),
      outputSchema: RelateResultSchema,
    },
    queuedMutation(
      async (
        { fromId, toId, bidirectional, cwd, allowProtectedBranch: allowProtectedBranchArg = false },
        requestCtx,
      ) => {
        const branchConsent = readProtectedBranchConsentState(requestCtx);
        const allowProtectedBranch = allowProtectedBranchArg || branchConsent === "granted";
        await ensureBranchSynced(ctx, cwd, requestProgress(requestCtx));
        guardIdsAgainstDocumentSourceMutation([fromId, toId], "unrelate");
        const project = await resolveProject(ctx, cwd);
        const projectId = project?.id;
        if (projectId) await ensureAttachmentsLoaded(ctx, projectId);

        const [foundFrom, foundTo] = await Promise.all([
          ctx.vaultManager.findNote(fromId, cwd, { mutable: true, projectId }),
          ctx.vaultManager.findNote(toId, cwd, { mutable: true, projectId }),
        ]);

        if (!foundFrom && !foundTo) {
          const [foundFromAny, foundToAny] = await Promise.all([
            ctx.vaultManager.findNote(fromId, cwd, { mutable: false, projectId }),
            ctx.vaultManager.findNote(toId, cwd, { mutable: false, projectId }),
          ]);
          if (foundFromAny && foundFromAny.vault.provenance === "project-attached") {
            return {
              content: [
                { type: "text", text: attachedVaultErrorMessage(fromId, foundFromAny.vault) },
              ],
              isError: true,
            };
          }
          if (foundToAny && foundToAny.vault.provenance === "project-attached") {
            return {
              content: [{ type: "text", text: attachedVaultErrorMessage(toId, foundToAny.vault) }],
              isError: true,
            };
          }
        }

        const now = isoDateString(new Date().toISOString());
        const vaultChanges = new Map<Vault, string[]>();

        // The relationship edge may be stored on either endpoint: forward
        // directional types store it on `from`, while passive `supersedes` stores
        // it on the superseded (`to`) note. `unrelate` has no type parameter, so
        // it inspects and cleans both endpoints whenever the pair is found.
        const noteProjectIdForVault = (vault: Vault) =>
          vault === foundFrom?.vault
            ? (foundFrom.note.project ?? undefined)
            : (foundTo?.note.project ?? undefined);
        const mutableVaults = new Set<Vault>();
        if (foundFrom) mutableVaults.add(foundFrom.vault);
        if (foundTo) mutableVaults.add(foundTo.vault);
        const preChecks = await Promise.all(
          Array.from(mutableVaults).map((vault) =>
            checkVaultProtectedBranch({
              ctx,
              vault,
              allowProtectedBranch,
              toolName: "unrelate",
              noteProjectId: noteProjectIdForVault(vault),
            }),
          ),
        );
        for (const check of preChecks) {
          if (check.blocked) {
            if (branchConsent === "denied") {
              return {
                content: [{ type: "text", text: check.message }],
                isError: true,
              };
            }
            return protectedBranchDecision(requestCtx, check);
          }
        }

        if (foundFrom) {
          const { note: fromNote, vault: fromVault } = foundFrom;
          const filtered = (fromNote.relatedTo ?? []).filter((r) => r.id !== toId);
          const fromRelExisted = (fromNote.relatedTo?.length ?? 0) > filtered.length;
          if (fromRelExisted) {
            await fromVault.storage.writeNote({ ...fromNote, relatedTo: filtered, updatedAt: now });
            const files = vaultChanges.get(fromVault) ?? [];
            files.push(ctx.vaultManager.noteRelPath(fromVault, fromId));
            vaultChanges.set(fromVault, files);
          }
        }

        if (foundTo) {
          const { note: toNote, vault: toVault } = foundTo;
          const filtered = (toNote.relatedTo ?? []).filter((r) => r.id !== fromId);
          const toRelExisted = (toNote.relatedTo?.length ?? 0) > filtered.length;
          if (toRelExisted) {
            await toVault.storage.writeNote({ ...toNote, relatedTo: filtered, updatedAt: now });
            const files = vaultChanges.get(toVault) ?? [];
            files.push(ctx.vaultManager.noteRelPath(toVault, toId));
            vaultChanges.set(toVault, files);
          }
        }

        // Check for uncommitted changes from a previous failed attempt
        if (vaultChanges.size === 0) {
          // If no relationships were found in note content, check git status for pending changes
          const allVaults = new Set<Vault>();
          if (foundFrom) allVaults.add(foundFrom.vault);
          if (foundTo) allVaults.add(foundTo.vault);

          for (const vault of allVaults) {
            const noteIds: string[] = [];
            if (foundFrom && foundFrom.vault === vault) noteIds.push(fromId);
            if (foundTo && foundTo.vault === vault) noteIds.push(toId);

            const pendingFiles = await ctx.vaultManager.getPendingNoteFiles(vault, noteIds);

            if (pendingFiles.length > 0) {
              // Commit the pending changes from previous failed attempt
              const found = foundFrom?.vault === vault ? foundFrom : foundTo;
              const commitBody = found
                ? formatCommitBody({
                    noteId: found.note.id,
                    noteTitle: found.note.title,
                    projectName: found.note.projectName,
                  })
                : undefined;
              const commitMessage = `unrelate: ${fromId} ↔ ${toId}`;
              const commitStatus = await commitVaultWithProtection({
                ctx,
                vault,
                commitMessage,
                files: pendingFiles,
                commitBody,
                allowProtectedBranch,
                toolName: "unrelate",
                noteProjectId: noteProjectIdForVault(vault),
              });

              if (commitStatus.status === "committed") {
                await pushAfterMutation(ctx, vault);
              }

              const retry = buildMutationRetryContract({
                commit: commitStatus,
                commitMessage,
                commitBody,
                files: pendingFiles,
                cwd,
                vault,
                mutationApplied: true,
                preferredRecovery: "rerun-tool-call-serial",
              });

              const structuredContent: RelateResult = {
                action: "unrelated",
                fromId,
                toId,
                type: "related-to",
                bidirectional,
                notesModified: pendingFiles.map((f: string) => path.basename(f, ".md")),
                retry,
              };

              const retrySummary = formatRetrySummary(retry);
              return {
                content: [
                  {
                    type: "text",
                    text: `Reconciled pending commit for relationship removal between \`${fromId}\` and \`${toId}\`${retrySummary ? `\n${retrySummary}` : ""}`,
                  },
                ],
                structuredContent,
              };
            }
          }

          return {
            content: [
              { type: "text", text: `No relationship found between '${fromId}' and '${toId}'` },
            ],
            isError: true,
          };
        }

        let retry: MutationRetryContract | undefined;
        for (const [vault, files] of vaultChanges) {
          const found = foundFrom?.vault === vault ? foundFrom : foundTo;
          const commitBody = found
            ? formatCommitBody({
                noteId: found.note.id,
                noteTitle: found.note.title,
                projectName: found.note.projectName,
              })
            : undefined;
          const commitMessage = `unrelate: ${fromId} ↔ ${toId}`;
          const commitStatus = await commitVaultWithProtection({
            ctx,
            vault,
            commitMessage,
            files,
            commitBody,
            allowProtectedBranch,
            toolName: "unrelate",
            noteProjectId: noteProjectIdForVault(vault),
          });
          if (!retry) {
            retry = buildMutationRetryContract({
              commit: commitStatus,
              commitMessage,
              commitBody,
              files,
              cwd,
              vault,
              mutationApplied: true,
              preferredRecovery: "rerun-tool-call-serial",
            });
          }
          if (commitStatus.status === "committed") {
            await pushAfterMutation(ctx, vault);
          }
        }

        const modifiedNoteIds: string[] = [];
        for (const [, files] of vaultChanges) {
          modifiedNoteIds.push(...files.map((f) => path.basename(f, ".md")));
        }

        const structuredContent: RelateResult = {
          action: "unrelated",
          fromId,
          toId,
          type: "related-to", // not tracked for unrelate
          bidirectional,
          notesModified: modifiedNoteIds,
          retry,
        };

        const retrySummary = formatRetrySummary(retry);
        invalidateActiveProjectCache();
        return {
          content: [
            {
              type: "text",
              text: `Removed relationship between \`${fromId}\` and \`${toId}\`${retrySummary ? `\n${retrySummary}` : ""}`,
            },
          ],
          structuredContent,
        };
      },
    ),
  );
}
