import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { requestProgress } from "../helpers/progress.js";
import type { ServerContext } from "../server-context.js";
import type { Vault } from "../vault.js";
import { EntityRefSchema, MoveResultSchema, type MoveResult } from "../structured-content.js";
import { projectParam, resolveProject, ensureBranchSynced } from "../helpers/project.js";
import { memoryId, isoDateString } from "../brands.js";
import { formatPersistenceSummary } from "../helpers/persistence.js";
import { moveNoteBetweenVaults, projectNotFoundResponse, storageLabel } from "../helpers/vault.js";
import { checkVaultProtectedBranch } from "../helpers/git-commit.js";
import { protectedBranchDecision, readProtectedBranchConsentState } from "../helpers/mrtr.js";
import { attempt, getErrorMessage } from "../error-utils.js";
import { invalidateActiveProjectCache } from "../cache.js";
import { guardAgainstDocumentSourceMutation } from "../mutation-guard.js";
import { queuedMutation } from "../helpers/mutation-queue.js";

export function registerMoveMemoryTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "move_memory",
    {
      title: "Move Memory",
      description:
        "Use after `where_is_memory` or `get` confirms a memory is stored in the wrong place.\n\n" +
        "Use this when:\n" +
        "- A note is stored in the wrong place\n" +
        "- Project-specific knowledge should move between shared project storage and main storage\n" +
        "- A note should live in a specific sub-vault such as `.mnemonic-lib`\n\n" +
        "Do not use this when:\n" +
        "- You only need to edit the note content; use `update`\n" +
        "- You want to delete the note; use `forget`\n\n" +
        "Returns: moved id, from/to vault labels, project association, persistence status.\n\n" +
        "Writable attachments: can move notes in writable attached vaults.\n\n" +
        "[mutating: moves note between vaults, may adjust project association, git commits, may push]\n\n" +
        "Typical next step:\n" +
        "- Use `where_is_memory` or `get` to verify the final state.\n" +
        "- Use `relate` if the moved memory connects to existing notes in the new vault.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        id: EntityRefSchema.describe(
          "Exact memory id, or a document/chunk handle (doc:... / chunk:...). Document entities are read-only and rejected. Use an id returned by `recall`, `list`, `recent_memories`, or `where_is`.",
        ),
        target: z
          .enum(["main-vault", "project-vault", "global", "project"])
          .optional()
          .describe(
            "Destination: 'main-vault' (or 'global') for private/global storage, 'project-vault' (or 'project') for shared project storage. 'global'/'project' mirror remember's scope vocabulary.",
          ),
        scope: z
          .enum(["global", "project"])
          .optional()
          .describe(
            "Alias for `target` using remember's scope vocabulary: 'global' = main vault, 'project' = project vault. Pass either `target` or `scope`, not both.",
          ),
        vaultFolder: z
          .string()
          .optional()
          .describe(
            "Optional target project vault folder name, such as `.mnemonic-lib`. " +
              "Use this only when moving into a specific sub-vault instead of the primary project vault.",
          ),
        cwd: projectParam,
        allowProtectedBranch: z
          .boolean()
          .optional()
          .describe(
            "One-time override for protected branch checks. " +
              "When true, move_memory can commit on a protected branch without changing project policy.",
          ),
      }),
      outputSchema: MoveResultSchema,
    },
    queuedMutation(
      async (
        {
          id,
          target,
          scope,
          vaultFolder,
          cwd,
          allowProtectedBranch: allowProtectedBranchArg = false,
        },
        requestCtx,
      ) => {
        const branchConsent = readProtectedBranchConsentState(requestCtx);
        const allowProtectedBranch = allowProtectedBranchArg || branchConsent === "granted";

        // Accept remember's scope vocabulary alongside the native target names:
        // 'global'/'project' normalize to 'main-vault'/'project-vault'. Exactly
        // one of target/scope must be provided.
        if (target !== undefined && scope !== undefined) {
          return {
            content: [
              {
                type: "text",
                text: "Pass either `target` or `scope`, not both. They are aliases for the destination vault.",
              },
            ],
            isError: true,
          };
        }
        const rawTarget = target ?? scope;
        if (rawTarget === undefined) {
          return {
            content: [
              {
                type: "text",
                text: "Missing destination: pass `target` ('main-vault' or 'project-vault') or its alias `scope` ('global' or 'project').",
              },
            ],
            isError: true,
          };
        }
        const normalizedTarget =
          rawTarget === "global"
            ? ("main-vault" as const)
            : rawTarget === "project"
              ? ("project-vault" as const)
              : rawTarget;
        if (normalizedTarget !== "main-vault" && normalizedTarget !== "project-vault") {
          return {
            content: [
              {
                type: "text",
                text: `Invalid destination '${String(rawTarget)}'. Use 'main-vault'/'global' or 'project-vault'/'project'.`,
              },
            ],
            isError: true,
          };
        }
        await ensureBranchSynced(ctx, cwd, requestProgress(requestCtx));
        guardAgainstDocumentSourceMutation(id, "move");

        const found = await ctx.vaultManager.findNote(id, cwd, { mutable: true });
        if (!found) {
          const foundAny = await ctx.vaultManager.findNote(id, cwd, { mutable: false });
          if (foundAny) {
            if (foundAny.vault.writable) {
              // Should not happen: writable attached vaults appear in mutable search
              return {
                content: [
                  {
                    type: "text",
                    text: `Memory '${id}' is in an attached vault that appears non-writable.`,
                  },
                ],
                isError: true,
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: `Memory '${id}' is in an attached vault and cannot be moved. Attached vaults are read-only.`,
                },
              ],
              isError: true,
            };
          }
          return {
            content: [{ type: "text", text: `No memory found with id '${id}'` }],
            isError: true,
          };
        }

        const currentStorage = storageLabel(found.vault);

        let targetVault: Vault;
        let targetProject: Awaited<ReturnType<typeof resolveProject>> | undefined;
        if (normalizedTarget === "main-vault") {
          targetVault = ctx.vaultManager.main;
        } else {
          if (!cwd) {
            return {
              content: [
                {
                  type: "text",
                  text: "Moving into a project vault requires `cwd` so mnemonic can resolve the destination project.",
                },
              ],
              isError: true,
            };
          }

          if (vaultFolder) {
            // Target a specific submodule vault by folder name.
            const subVault = await ctx.vaultManager.getVaultByFolder(cwd, vaultFolder);
            if (!subVault) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Vault folder '${vaultFolder}' not found under the git root for: ${cwd}`,
                  },
                ],
                isError: true,
              };
            }
            targetVault = subVault;
          } else {
            // Default: primary project vault (.mnemonic).
            const projectVault = await ctx.vaultManager.getOrCreateProjectVault(cwd);
            if (!projectVault) {
              return {
                content: [{ type: "text", text: `Could not resolve a project vault for: ${cwd}` }],
                isError: true,
              };
            }
            targetVault = projectVault;
          }

          targetProject = await resolveProject(ctx, cwd);
          if (!targetProject) {
            return projectNotFoundResponse(cwd);
          }
        }

        // Check if the note is already in the target vault.
        if (found.vault.storage.vaultPath === targetVault.storage.vaultPath) {
          const targetLabel = storageLabel(targetVault);
          return {
            content: [
              { type: "text", text: `Memory '${id}' is already stored in ${targetLabel}.` },
            ],
            isError: true,
          };
        }

        const targetLabel = storageLabel(targetVault);
        const existing = await targetVault.storage.readNote(memoryId(id));
        if (existing) {
          return {
            content: [
              {
                type: "text",
                text: `Cannot move '${id}' because a note with that id already exists in ${targetLabel}.`,
              },
            ],
            isError: true,
          };
        }

        let noteToWrite = found.note;
        let metadataRewritten = false;
        if (normalizedTarget === "project-vault" && targetProject) {
          const rewrittenProject = targetProject.id;
          const rewrittenProjectName = targetProject.name;
          metadataRewritten =
            noteToWrite.project !== rewrittenProject ||
            noteToWrite.projectName !== rewrittenProjectName;
          noteToWrite = {
            ...noteToWrite,
            project: rewrittenProject,
            projectName: rewrittenProjectName,
            updatedAt: isoDateString(new Date().toISOString()),
          };
        }

        // Pre-check protected branches for both source and target vaults before
        // mutating anything, so an MRTR consent round happens before any write.
        const movePreChecks = await Promise.all([
          checkVaultProtectedBranch({
            ctx,
            vault: found.vault,
            allowProtectedBranch,
            toolName: "move_memory",
            noteProjectId: found.note.project ?? undefined,
          }),
          checkVaultProtectedBranch({
            ctx,
            vault: targetVault,
            allowProtectedBranch,
            toolName: "move_memory",
            noteProjectId: targetProject?.id,
          }),
        ]);
        for (const check of movePreChecks) {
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

        const moveAttempt = await attempt("move:between-vaults", () =>
          moveNoteBetweenVaults(
            ctx,
            found,
            targetVault,
            noteToWrite,
            cwd,
            allowProtectedBranch,
            targetProject?.id,
          ),
        );
        if (!moveAttempt.ok) {
          const message = getErrorMessage(moveAttempt.error);
          return { content: [{ type: "text", text: message }], isError: true };
        }
        const moveResult = moveAttempt.value;
        const movedNote = moveResult.note;
        const associationValue =
          movedNote.projectName && movedNote.project
            ? `${movedNote.projectName} (${movedNote.project})`
            : (movedNote.projectName ?? movedNote.project ?? "global");

        const structuredContent: MoveResult = {
          action: "moved",
          id,
          fromVault: currentStorage,
          toVault: targetLabel,
          projectAssociation: associationValue,
          title: movedNote.title,
          metadataRewritten,
          persistence: moveResult.persistence,
        };

        const associationText = metadataRewritten
          ? `Project association is now ${associationValue}.`
          : `Project association remains ${associationValue}.`;

        invalidateActiveProjectCache();
        return {
          content: [
            {
              type: "text",
              text: `Moved '${id}' from ${currentStorage} to ${targetLabel}. ${associationText}\n${formatPersistenceSummary(moveResult.persistence)}`,
            },
          ],
          structuredContent,
        };
      },
    ),
  );
}
