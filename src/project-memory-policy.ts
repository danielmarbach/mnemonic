export type WriteScope = "project" | "global";
export const WRITE_SCOPES = ["project", "global"] as const satisfies readonly WriteScope[];
export type ProjectPolicyScope = WriteScope | "ask";
export const PROJECT_POLICY_SCOPES = [
  "project",
  "global",
  "ask",
] as const satisfies readonly ProjectPolicyScope[];

export type ConsolidationMode = "supersedes" | "delete";
export const CONSOLIDATION_MODES = [
  "supersedes",
  "delete",
] as const satisfies readonly ConsolidationMode[];

export type ProtectedBranchBehavior = "ask" | "block" | "allow";
export const PROTECTED_BRANCH_BEHAVIORS = [
  "ask",
  "block",
  "allow",
] as const satisfies readonly ProtectedBranchBehavior[];
export const DEFAULT_PROTECTED_BRANCH_PATTERNS = ["main", "master", "release*"] as const;

export const CLEARABLE_POLICY_FIELDS = [
  "defaultScope",
  "consolidationMode",
  "protectedBranchBehavior",
  "protectedBranchPatterns",
] as const;
export type ClearablePolicyField = (typeof CLEARABLE_POLICY_FIELDS)[number];

export interface ProjectMemoryPolicy {
  projectId: string;
  projectName?: string;
  /** Unset means no deliberate choice: writes follow normal routing and the scope-conflict guard stays off. */
  defaultScope?: ProjectPolicyScope;
  /** Default consolidation mode for this project. "supersedes" preserves history, "delete" removes sources. */
  consolidationMode?: ConsolidationMode;
  /** Globbing patterns used to identify protected branches in local workflows. */
  protectedBranchPatterns?: string[];
  /** Behavior when current branch matches a protected branch pattern. */
  protectedBranchBehavior?: ProtectedBranchBehavior;
  updatedAt: string;
}

export function resolveConsolidationMode(
  policy: ProjectMemoryPolicy | undefined,
): ConsolidationMode {
  return policy?.consolidationMode ?? "supersedes";
}

export type PolicyFields = Pick<ProjectMemoryPolicy, ClearablePolicyField>;

export function hasPolicyFields(policy: PolicyFields): boolean {
  return CLEARABLE_POLICY_FIELDS.some((field) => policy[field] !== undefined);
}

function hasProtectedBranchPatterns(policy: ProjectMemoryPolicy | undefined): boolean {
  return normalizeProtectedBranchPatterns(policy?.protectedBranchPatterns) !== undefined;
}

export function resolveProtectedBranchBehavior(
  policy: ProjectMemoryPolicy | undefined,
): ProtectedBranchBehavior {
  if (policy?.protectedBranchBehavior) {
    return policy.protectedBranchBehavior;
  }

  // Scope-only policies predate branch settings (#51) and keep committing without prompts.
  if (policy?.defaultScope !== undefined && !hasProtectedBranchPatterns(policy)) {
    return "allow";
  }

  return "ask";
}

export const EFFECTIVE_WRITE_SCOPES = [...WRITE_SCOPES, "ask"] as const satisfies readonly (
  WriteScope | "ask"
)[];

export interface EffectiveProjectPolicy {
  writeScope: (typeof EFFECTIVE_WRITE_SCOPES)[number];
  consolidationMode: ConsolidationMode;
  protectedBranchBehavior: ProtectedBranchBehavior;
  protectedBranchPatterns: string[];
}

export function resolveEffectivePolicy(
  policy: ProjectMemoryPolicy | undefined,
  projectVaultExists: boolean,
): EffectiveProjectPolicy {
  return {
    writeScope: resolveWriteScope(undefined, policy?.defaultScope, true, projectVaultExists),
    consolidationMode: resolveConsolidationMode(policy),
    protectedBranchBehavior: resolveProtectedBranchBehavior(policy),
    protectedBranchPatterns: resolveProtectedBranchPatterns(policy),
  };
}

export function formatEffectivePolicy(effective: EffectiveProjectPolicy): string {
  return (
    `effective: writeScope=${effective.writeScope}, consolidationMode=${effective.consolidationMode}, ` +
    `protectedBranchBehavior=${effective.protectedBranchBehavior}, ` +
    `protectedBranchPatterns=${effective.protectedBranchPatterns.join("|")}`
  );
}

/** Trims patterns; an empty result means "no saved patterns" so built-in defaults apply. */
export function normalizeProtectedBranchPatterns(
  patterns: readonly string[] | undefined,
): string[] | undefined {
  const normalized = patterns?.map((pattern) => pattern.trim()).filter((p) => p.length > 0);
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function resolveProtectedBranchPatterns(policy: ProjectMemoryPolicy | undefined): string[] {
  return (
    normalizeProtectedBranchPatterns(policy?.protectedBranchPatterns) ?? [
      ...DEFAULT_PROTECTED_BRANCH_PATTERNS,
    ]
  );
}

export function branchMatchesProtectedPattern(branch: string, pattern: string): boolean {
  if (!pattern.includes("*")) {
    return branch === pattern;
  }
  const parts = pattern.split("*");
  if (parts.length === 0) return false;
  if (parts.length > 11) return false;
  let remaining = branch;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    if (i === 0) {
      if (pattern.startsWith("*")) {
        if (part !== "" && !remaining.includes(part)) return false;
        if (part !== "") remaining = remaining.slice(remaining.indexOf(part) + part.length);
      } else {
        if (!remaining.startsWith(part)) return false;
        remaining = remaining.slice(part.length);
      }
    } else if (i === parts.length - 1 && !pattern.endsWith("*")) {
      if (part !== "" && !remaining.endsWith(part)) return false;
    } else {
      if (part === "") continue;
      const idx = remaining.indexOf(part);
      if (idx === -1) return false;
      remaining = remaining.slice(idx + part.length);
    }
  }
  return true;
}

export function isProtectedBranch(branch: string, patterns: string[]): boolean {
  return patterns.some((pattern) => branchMatchesProtectedPattern(branch, pattern));
}

export function resolveWriteScope(
  explicitScope: WriteScope | undefined,
  projectPolicyScope: ProjectPolicyScope | undefined,
  hasProjectContext: boolean,
  projectVaultExists: boolean = true,
): WriteScope | "ask" {
  if (explicitScope) {
    return explicitScope;
  }

  if (projectPolicyScope) {
    return projectPolicyScope;
  }

  // No policy and no existing project vault: project hasn't adopted mnemonic yet.
  // Ask rather than silently creating .mnemonic/.
  if (hasProjectContext && !projectVaultExists) {
    return "ask";
  }

  return hasProjectContext ? "project" : "global";
}

/**
 * Whether an explicitly passed `scope` contradicts the project's saved
 * write-scope policy. An explicit scope that matches the policy agrees with
 * it, but an "ask" policy is contradicted by any explicit scope because the
 * user asked to choose every time. Agents habitually pass the schema default
 * explicitly, so without this check a saved routing rule can be silently
 * overridden (see the kimi/NServiceBus incident).
 */
export function explicitScopeConflictsWithPolicy(
  explicitScope: WriteScope | undefined,
  policyScope: ProjectPolicyScope | undefined,
): boolean {
  if (explicitScope === undefined || policyScope === undefined) {
    return false;
  }
  return policyScope === "ask" || explicitScope !== policyScope;
}
