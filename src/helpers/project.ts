import { z } from "zod";
import path from "path";
import { simpleGit } from "simple-git";
import {
  detectProject,
  resolveProjectIdentity,
  type ProjectIdentityResolution,
} from "../project.js";
import type { ServerContext } from "../server-context.js";
import type { ProjectRef } from "../structured-content.js";
import type { MnemonicVaultAttachmentConfig } from "../vault.js";
import { invalidateActiveProjectCache } from "../cache.js";
import type { ReportProgress } from "./progress.js";
import { checkBranchChange } from "../branch-tracker.js";
import { backfillEmbeddingsAfterSync, removeStaleEmbeddings } from "./embed.js";
import { expandHomePath } from "../paths.js";
import { attempt as attemptFn, getErrorMessage } from "../error-utils.js";
import { runInMutationQueue } from "./mutation-queue.js";

const missingCwdHintText =
  "Note: no cwd was provided — only global memories were searched. Pass the project's absolute working directory to also search project memories.";

/**
 * Trailing line for read tools when cwd was omitted: without cwd only the
 * global main vault is visible, so the caller must learn that project memories
 * were not searched and can self-correct on the next call.
 */
export function missingCwdHint(cwd: string | undefined): string {
  return cwd ? "" : `\n${missingCwdHintText}`;
}

export const projectParam = z
  .string()
  .optional()
  .describe(
    "Absolute path of the project working directory. Required for project-scoped routing, vault selection, and search boosting. Without it, only the global main vault is used: project memories are invisible to reads, and writes land in the main vault.",
  );

export async function resolveProject(ctx: ServerContext, cwd?: string) {
  if (!cwd) return undefined;
  return detectProject(cwd, {
    getProjectIdentityOverride: async (projectId) =>
      ctx.configStore.getProjectIdentityOverride(projectId),
  });
}

export function toProjectRef(
  project?: { id: string; name: string } | null,
): ProjectRef | undefined {
  return project ? { id: project.id, name: project.name } : undefined;
}

export function noteProjectRef(note: {
  project?: string;
  projectName?: string;
}): ProjectRef | undefined {
  if (!note.project || !note.projectName) {
    return undefined;
  }

  return {
    id: note.project,
    name: note.projectName,
  };
}

export async function resolveProjectIdentityForCwd(
  ctx: ServerContext,
  cwd?: string,
): Promise<ProjectIdentityResolution | undefined> {
  if (!cwd) return undefined;
  const identity = await resolveProjectIdentity(cwd, {
    getProjectIdentityOverride: async (projectId) =>
      ctx.configStore.getProjectIdentityOverride(projectId),
  });
  return identity ?? undefined;
}

export function describeProject(project: Awaited<ReturnType<typeof resolveProject>>): string {
  return project ? `project '${project.name}' (${project.id})` : "global";
}

export async function ensureBranchSynced(
  ctx: ServerContext,
  cwd?: string,
  report?: ReportProgress,
): Promise<boolean> {
  if (!cwd) return false;

  const previousBranch = await checkBranchChange(cwd);
  if (!previousBranch) return false;
  await report?.("Branch changed: syncing vaults");

  console.error(`[branch] Detected branch change from '${previousBranch}' — auto-syncing`);

  const projectVault = await ctx.vaultManager.getProjectVaultIfExists(cwd);

  await Promise.all([
    runInMutationQueue(async () => {
      const result = await ctx.vaultManager.main.git.sync();
      // The pull may have replaced config.json.
      ctx.configStore.invalidateCache();
      return result;
    }).then(async (result) => {
      console.error(`[branch] Main vault sync: ${JSON.stringify(result)}`);
      const backfill = await backfillEmbeddingsAfterSync(
        ctx,
        ctx.vaultManager.main.storage,
        "main vault",
        [],
        true,
        report,
      );
      console.error(
        `[branch] Main vault embedded ${backfill.embedded} notes${
          backfill.failed.length > 0
            ? `, ${backfill.failed.length} failed (e.g. "${backfill.failed[0]?.error ?? "unknown"}")`
            : ""
        }`,
      );
      return result;
    }),
    projectVault
      ? runInMutationQueue(() => projectVault.git.sync()).then(async (result) => {
          console.error(`[branch] Project vault sync: ${JSON.stringify(result)}`);
          const backfill = await backfillEmbeddingsAfterSync(
            ctx,
            projectVault.storage,
            "project vault",
            [],
            true,
            report,
          );
          console.error(
            `[branch] Project vault embedded ${backfill.embedded} notes${
              backfill.failed.length > 0
                ? `, ${backfill.failed.length} failed (e.g. "${backfill.failed[0]?.error ?? "unknown"}")`
                : ""
            }`,
          );
          return result;
        })
      : Promise.resolve(undefined),
  ]);

  const project = await resolveProject(ctx, cwd);
  if (project) {
    await syncAttachedVaultsOnBranchChange(ctx, project.id);
  }

  invalidateActiveProjectCache();

  return true;
}

async function syncAttachedVaultsOnBranchChange(
  ctx: ServerContext,
  projectId: string,
): Promise<void> {
  const attachmentConfigs = await ctx.configStore.getProjectAttachments(projectId);
  const enabledAttachments = attachmentConfigs.filter(
    (a): a is MnemonicVaultAttachmentConfig =>
      a.enabled && a.kind === "mnemonic-vault" && !!(a as MnemonicVaultAttachmentConfig).branch,
  );
  if (enabledAttachments.length === 0) return;

  for (const attConfig of enabledAttachments) {
    const label = `attached:${attConfig.projectSlug}`;
    const resolvedLocalPath = path.resolve(expandHomePath(attConfig.localPath));
    const fetchResult = await runInMutationQueue(() =>
      attemptFn("branch-sync:attachment-fetch", async () => {
        const git = simpleGit(resolvedLocalPath);
        await git.fetch("origin");
        const newTipResult = await git.raw(["rev-parse", attConfig.branch]).catch(() => null);
        return newTipResult?.trim() ?? "";
      }),
    );

    if (!fetchResult.ok) {
      console.error(`[branch] ${label}: fetch failed — ${getErrorMessage(fetchResult.error)}`);
      continue;
    }

    const newTip = fetchResult.value;
    if (newTip && newTip !== attConfig.branchTipHash) {
      const updatedConfigs = attachmentConfigs.map((a) =>
        a.projectSlug === attConfig.projectSlug
          ? { ...a, branchTipHash: newTip, updatedAt: new Date().toISOString() }
          : a,
      );
      const loadedVaults = await runInMutationQueue(async () => {
        await ctx.configStore.setProjectAttachments(projectId, updatedConfigs);
        ctx.vaultManager.clearAttachmentCaches();
        ctx.vaultManager.setAttachmentConfigs(projectId, updatedConfigs);
        return ctx.vaultManager.loadAttachmentsForProject(projectId);
      });
      const staleVault = loadedVaults.find(
        (v) => v.attachmentRef?.projectSlug === attConfig.projectSlug,
      );
      if (staleVault) {
        const currentIds = new Set(
          (await staleVault.storage.listNoteIds()).map((id) => id as string),
        );
        const allEmbeddings = await staleVault.storage.listEmbeddings();
        const staleIds = allEmbeddings
          .filter((e) => !currentIds.has(e.id as string))
          .map((e) => e.id as string);
        if (staleIds.length > 0) {
          await removeStaleEmbeddings(staleVault.storage, staleIds);
          console.error(`[branch] ${label}: removed ${staleIds.length} stale embedding(s).`);
        }
      }
      console.error(
        `[branch] ${label}: branch tip changed (${attConfig.branchTipHash.substring(0, 8)} → ${newTip.substring(0, 8)}), cache invalidated.`,
      );
    }
  }
}
