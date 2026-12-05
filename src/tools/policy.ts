import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { ServerContext } from "../server-context.js";
import { resolveProject as resolveProjectFromModule } from "../helpers/project.js";
import { projectNotFoundResponse } from "../helpers/vault.js";
import {
  CLEARABLE_POLICY_FIELDS,
  CONSOLIDATION_MODES,
  PROTECTED_BRANCH_BEHAVIORS,
  PROJECT_POLICY_SCOPES,
  formatEffectivePolicy,
  hasPolicyFields,
  normalizeProtectedBranchPatterns,
  resolveEffectivePolicy,
  type EffectiveProjectPolicy,
  type PolicyFields,
  type ProjectMemoryPolicy,
} from "../project-memory-policy.js";
import { formatCommitBody } from "../helpers/git-commit.js";
import {
  pushAfterMutation as pushAfterMutationFromModule,
  buildMutationRetryContract,
  formatRetrySummary,
} from "../helpers/persistence.js";
import { PolicyResultSchema, type PolicyResult } from "../structured-content.js";

async function resolveEffectivePolicyForCwd(
  ctx: ServerContext,
  cwd: string,
  policy: ProjectMemoryPolicy | undefined,
): Promise<EffectiveProjectPolicy> {
  const projectVaultExists = Boolean(await ctx.vaultManager.getProjectVaultIfExists(cwd));
  return resolveEffectivePolicy(policy, projectVaultExists);
}

export function registerSetProjectMemoryPolicyTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "set_project_memory_policy",
    {
      title: "Set Project Memory Policy",
      description:
        "Use this when:\n" +
        "- A project should default to project or global storage\n" +
        "- Protected-branch handling or consolidation behavior should be standardized\n" +
        "- A saved policy field should be removed so its fallback applies again (`clear`)\n\n" +
        "Do not use this when:\n" +
        "- You only need a one-off write location for a single `remember` call\n\n" +
        "Fields are independent: omitted fields keep their saved value, and setting one field never saves another. " +
        "Leave `defaultScope` unset unless the user chose a default write scope; a saved scope makes `remember` flag explicit scopes that contradict it.\n\n" +
        "Returns:\n" +
        "- `defaultScope`, `consolidationMode`, `protectedBranchBehavior`, `protectedBranchPatterns`: saved values only; absent means unset\n" +
        "- `effective`: values actually applied after fallbacks (`writeScope`, `consolidationMode`, `protectedBranchBehavior`, `protectedBranchPatterns`)\n" +
        "- `maxAttachmentsPerProject`, `updatedAt`, and `retry` when the commit failed\n\n" +
        "[mutating: writes config, git commits, may push]\n\n" +
        "Typical next step:\n" +
        "- Use `get_project_memory_policy` to verify the saved policy.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        cwd: z
          .string()
          .describe(
            "Absolute path of the project working directory. Required for project-scoped routing, vault selection, and search boosting.",
          ),
        defaultScope: z
          .enum(PROJECT_POLICY_SCOPES)
          .optional()
          .describe(
            "Default storage: 'project' = shared project vault, 'global' = private main vault, 'ask' = prompt each time. Omit unless the user chose a default.",
          ),
        consolidationMode: z
          .enum(CONSOLIDATION_MODES)
          .optional()
          .describe(
            "Default consolidation mode: 'supersedes' preserves history (default), 'delete' removes sources immediately",
          ),
        protectedBranchBehavior: z
          .enum(PROTECTED_BRANCH_BEHAVIORS)
          .optional()
          .describe(
            "Behavior for protected-branch matches during project-vault commits by mutating tools: 'ask', 'block', or 'allow'",
          ),
        protectedBranchPatterns: z
          .array(z.string())
          .optional()
          .describe(
            'Protected branch glob patterns. Defaults to ["main", "master", "release*"] when not set',
          ),
        clear: z
          .array(z.enum(CLEARABLE_POLICY_FIELDS))
          .optional()
          .describe(
            "Saved policy fields to remove so their fallback applies again. A field cannot be set and cleared in the same call. Clearing every field removes the saved policy.",
          ),
        maxAttachmentsPerProject: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe(
            "Maximum number of attachment vaults allowed per project. Clamped to [1, 20], default 5.",
          ),
      }),
      outputSchema: PolicyResultSchema,
    },
    async ({
      cwd,
      defaultScope,
      consolidationMode,
      protectedBranchBehavior,
      protectedBranchPatterns,
      clear,
      maxAttachmentsPerProject,
    }) => {
      const project = await resolveProjectFromModule(ctx, cwd);
      if (!project) {
        return projectNotFoundResponse(cwd);
      }

      const maxAttachmentsChanged = maxAttachmentsPerProject !== undefined;
      const cleared = new Set(clear ?? []);
      const provided: PolicyFields = {
        defaultScope,
        consolidationMode,
        protectedBranchBehavior,
        protectedBranchPatterns,
      };

      if (!hasPolicyFields(provided) && cleared.size === 0 && !maxAttachmentsChanged) {
        return {
          content: [
            {
              type: "text",
              text: "No policy fields provided. Set at least one of: defaultScope, consolidationMode, protectedBranchBehavior, protectedBranchPatterns, maxAttachmentsPerProject, or pass `clear`.",
            },
          ],
          isError: true,
        };
      }

      const setAndCleared = CLEARABLE_POLICY_FIELDS.filter(
        (field) => cleared.has(field) && provided[field] !== undefined,
      );
      if (setAndCleared.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: `Cannot set and clear the same policy field in one call: ${setAndCleared.join(", ")}.`,
            },
          ],
          isError: true,
        };
      }

      const existing = await ctx.configStore.getProjectPolicy(project.id);
      const saved: PolicyFields = {
        defaultScope: cleared.has("defaultScope")
          ? undefined
          : (defaultScope ?? existing?.defaultScope),
        consolidationMode: cleared.has("consolidationMode")
          ? undefined
          : (consolidationMode ?? existing?.consolidationMode),
        protectedBranchBehavior: cleared.has("protectedBranchBehavior")
          ? undefined
          : (protectedBranchBehavior ?? existing?.protectedBranchBehavior),
        protectedBranchPatterns: cleared.has("protectedBranchPatterns")
          ? undefined
          : protectedBranchPatterns !== undefined
            ? normalizeProtectedBranchPatterns(protectedBranchPatterns)
            : existing?.protectedBranchPatterns,
      };

      const now = new Date().toISOString();
      const policyRemains = hasPolicyFields(saved);
      const policy: ProjectMemoryPolicy | undefined = policyRemains
        ? { projectId: project.id, projectName: project.name, ...saved, updatedAt: now }
        : undefined;
      if (policy) {
        await ctx.configStore.setProjectPolicy(policy);
      } else {
        await ctx.configStore.deleteProjectPolicy(project.id);
      }

      if (maxAttachmentsChanged) {
        await ctx.configStore.setMaxAttachmentsPerProject(maxAttachmentsPerProject);
      }

      const effective = await resolveEffectivePolicyForCwd(ctx, cwd, policy);
      const savedScopeLabel = saved.defaultScope ?? "unset";
      const savedDetails = [
        `defaultScope=${savedScopeLabel}`,
        saved.consolidationMode ? `consolidationMode=${saved.consolidationMode}` : undefined,
        saved.protectedBranchBehavior
          ? `protectedBranchBehavior=${saved.protectedBranchBehavior}`
          : undefined,
        saved.protectedBranchPatterns
          ? `protectedBranchPatterns=${saved.protectedBranchPatterns.join("|")}`
          : undefined,
        maxAttachmentsChanged ? `maxAttachmentsPerProject=${maxAttachmentsPerProject}` : undefined,
      ]
        .filter(Boolean)
        .join(", ");
      const clearedStr = cleared.size > 0 ? ` (cleared: ${[...cleared].join(", ")})` : "";

      const commitBody = formatCommitBody({
        projectName: project.name,
        description: policyRemains
          ? `Default scope: ${savedScopeLabel}` +
            `${saved.consolidationMode ? `\nConsolidation mode: ${saved.consolidationMode}` : ""}` +
            `${saved.protectedBranchBehavior ? `\nProtected branch behavior: ${saved.protectedBranchBehavior}` : ""}` +
            `${saved.protectedBranchPatterns ? `\nProtected branch patterns: ${saved.protectedBranchPatterns.join(", ")}` : ""}` +
            `${cleared.size > 0 ? `\nCleared: ${[...cleared].join(", ")}` : ""}`
          : "Removed saved project memory policy; fallbacks apply.",
      });
      const commitMessage = policyRemains
        ? `policy: ${project.name} default scope ${savedScopeLabel}`
        : `policy: ${project.name} cleared`;
      const commitFiles = ["config.json"];
      const commitStatus = await ctx.vaultManager.main.git.commitWithStatus(
        commitMessage,
        commitFiles,
        commitBody,
      );
      const pushStatus =
        commitStatus.status === "committed"
          ? await pushAfterMutationFromModule(ctx, ctx.vaultManager.main)
          : { status: "skipped" as const, reason: "commit-failed" as const };
      const retry = buildMutationRetryContract({
        commit: commitStatus,
        commitMessage,
        commitBody,
        files: commitFiles,
        cwd,
        vault: ctx.vaultManager.main,
        mutationApplied: true,
      });

      const structuredContent: PolicyResult = {
        action: "policy_set",
        project: { id: project.id, name: project.name },
        ...saved,
        maxAttachmentsPerProject: maxAttachmentsChanged
          ? maxAttachmentsPerProject
          : await ctx.configStore.getMaxAttachmentsPerProject(),
        updatedAt: now,
        effective,
        retry,
      };

      const header = policyRemains
        ? `Project memory policy set for ${project.name}: ${savedDetails}${clearedStr}`
        : `Project memory policy cleared for ${project.name}; no saved fields remain${clearedStr}` +
          `${maxAttachmentsChanged ? `. maxAttachmentsPerProject=${maxAttachmentsPerProject}` : ""}`;

      return {
        content: [
          {
            type: "text",
            text:
              `${header}\n${formatEffectivePolicy(effective)}` +
              `${
                commitStatus.status === "failed"
                  ? `\n${formatRetrySummary(retry) ?? `Commit failed. Push status: ${pushStatus.status}.`}`
                  : ""
              }`,
          },
        ],
        structuredContent,
      };
    },
  );
}

export function registerGetProjectMemoryPolicyTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "get_project_memory_policy",
    {
      title: "Get Project Memory Policy",
      description:
        "Use this when:\n" +
        "- You want to confirm the default write scope before storing memory\n" +
        "- You are debugging why notes land in an unexpected vault\n" +
        "- You need to inspect protected-branch or consolidation defaults\n\n" +
        "Do not use this when:\n" +
        "- You want to change the policy; use `set_project_memory_policy`\n\n" +
        "Returns:\n" +
        "- `defaultScope`, `consolidationMode`, `protectedBranchBehavior`, `protectedBranchPatterns`: saved values only; absent means unset\n" +
        "- `effective`: values actually applied after fallbacks (`writeScope`, `consolidationMode`, `protectedBranchBehavior`, `protectedBranchPatterns`), present even with no saved policy\n" +
        "- `maxAttachmentsPerProject`, and `updatedAt` when a policy is saved\n\n" +
        "Typical next step:\n" +
        "- Call `remember` with explicit `scope` for a one-off override, or `set_project_memory_policy` to change defaults.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.object({
        cwd: z
          .string()
          .describe(
            "Absolute path of the project working directory. Required for project-scoped routing, vault selection, and search boosting.",
          ),
      }),
      outputSchema: PolicyResultSchema,
    },
    async ({ cwd }) => {
      const project = await resolveProjectFromModule(ctx, cwd);
      if (!project) {
        return projectNotFoundResponse(cwd);
      }

      const [policy, maxAttachmentsPerProject] = await Promise.all([
        ctx.configStore.getProjectPolicy(project.id),
        ctx.configStore.getMaxAttachmentsPerProject(),
      ]);
      const effective = await resolveEffectivePolicyForCwd(ctx, cwd, policy);
      if (!policy) {
        const structuredContent: PolicyResult = {
          action: "policy_shown",
          project: { id: project.id, name: project.name },
          maxAttachmentsPerProject,
          effective,
        };
        return {
          content: [
            {
              type: "text",
              text:
                `No project memory policy set for ${project.name}. maxAttachmentsPerProject=${maxAttachmentsPerProject}.\n` +
                formatEffectivePolicy(effective),
            },
          ],
          structuredContent,
        };
      }

      const structuredContent: PolicyResult = {
        action: "policy_shown",
        project: { id: project.id, name: project.name },
        defaultScope: policy.defaultScope,
        consolidationMode: policy.consolidationMode,
        protectedBranchBehavior: policy.protectedBranchBehavior,
        protectedBranchPatterns: policy.protectedBranchPatterns,
        maxAttachmentsPerProject,
        updatedAt: policy.updatedAt,
        effective,
      };

      const details = [
        `defaultScope=${policy.defaultScope ?? "unset"}`,
        policy.consolidationMode ? `consolidationMode=${policy.consolidationMode}` : undefined,
        policy.protectedBranchBehavior
          ? `protectedBranchBehavior=${policy.protectedBranchBehavior}`
          : undefined,
        policy.protectedBranchPatterns && policy.protectedBranchPatterns.length > 0
          ? `protectedBranchPatterns=${policy.protectedBranchPatterns.join("|")}`
          : undefined,
        `maxAttachmentsPerProject=${maxAttachmentsPerProject}`,
      ]
        .filter(Boolean)
        .join(", ");

      return {
        content: [
          {
            type: "text",
            text:
              `Project memory policy for ${project.name}: ${details} (updated ${policy.updatedAt})\n` +
              formatEffectivePolicy(effective),
          },
        ],
        structuredContent,
      };
    },
  );
}
