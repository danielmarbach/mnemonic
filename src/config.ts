import fs from "fs/promises";
import path from "path";
import { z } from "zod";

import { writeFileAtomically } from "./atomic-write.js";
import { attempt, attemptSync, debugLog, getErrorMessage } from "./error-utils.js";
import {
  CONSOLIDATION_MODES,
  PROJECT_POLICY_SCOPES,
  PROTECTED_BRANCH_BEHAVIORS,
  type ProjectMemoryPolicy,
} from "./project-memory-policy.js";
import { canonicalProjectId, pickCollidingEntry, type ProjectIdentityOverride } from "./project.js";
import type {
  ProjectAttachmentConfig,
  MnemonicVaultAttachmentConfig,
  DocumentSourceAttachmentConfig,
} from "./vault.js";
import { attachmentSlug } from "./brands.js";
import { validateBranch } from "./attached-storage.js";
import {
  isSafeAttachmentId,
  isValidAttachmentVaultFolder,
  isValidDocumentRoot,
} from "./validation.js";

export type MutationPushMode = "all" | "main-only" | "none";

export interface MnemonicConfig {
  schemaVersion: string;
  reindexEmbedConcurrency: number;
  mutationPushMode: MutationPushMode;
  projectMemoryPolicies: Record<string, ProjectMemoryPolicy>;
  projectIdentityOverrides: Record<string, ProjectIdentityOverride>;
  projectAttachments: Record<string, ProjectAttachmentConfig[]>;
  maxAttachmentsPerProject: number;
}

export const defaultConfig: MnemonicConfig = {
  // Keep this at the latest schema version. When adding a new latest-schema
  // migration, bump this value in the same change so fresh installs start at
  // the current schema instead of missing that migration.
  schemaVersion: "1.5",
  reindexEmbedConcurrency: 4,
  mutationPushMode: "main-only",
  projectMemoryPolicies: {},
  projectIdentityOverrides: {},
  projectAttachments: {},
  maxAttachmentsPerProject: 5,
};

function normalizeSchemaVersion(value: unknown): string {
  if (typeof value !== "string") {
    return defaultConfig.schemaVersion;
  }

  const trimmed = value.trim();
  return /^\d+(\.\d+)*$/.test(trimmed) ? trimmed : defaultConfig.schemaVersion;
}

function normalizeConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return defaultConfig.reindexEmbedConcurrency;
  }

  return Math.min(16, Math.max(1, Math.floor(value)));
}

function normalizeMutationPushMode(value: unknown): MutationPushMode {
  switch (value) {
    case "all":
    case "main-only":
    case "none":
      return value;
    default:
      return defaultConfig.mutationPushMode;
  }
}

function normalizeProjectIdentityOverrides(
  value: unknown,
): Record<string, ProjectIdentityOverride> {
  if (!value || typeof value !== "object") {
    return {};
  }

  const normalized: Record<string, ProjectIdentityOverride> = {};
  const legacyKeys = new Set<string>();
  for (const [rawProjectId, override] of Object.entries(value)) {
    if (!override || typeof override !== "object") {
      continue;
    }

    const remoteName = (override as { remoteName?: unknown }).remoteName;
    if (typeof remoteName !== "string" || remoteName.trim().length === 0) {
      continue;
    }

    const updatedAt = (override as { updatedAt?: unknown }).updatedAt;
    const projectId = canonicalProjectId(rawProjectId);
    const candidate = {
      value: {
        remoteName: remoteName.trim(),
        updatedAt: typeof updatedAt === "string" ? updatedAt : "",
      },
      wasLegacyKey: projectId !== rawProjectId,
    };
    const existing = normalized[projectId];
    const winner = existing
      ? pickCollidingEntry({ value: existing, wasLegacyKey: legacyKeys.has(projectId) }, candidate)
      : candidate;
    normalized[projectId] = winner.value;
    if (winner.wasLegacyKey) {
      legacyKeys.add(projectId);
    } else {
      legacyKeys.delete(projectId);
    }
  }

  return normalized;
}

function normalizeProjectMemoryPolicies(value: unknown): Record<string, ProjectMemoryPolicy> {
  if (!value || typeof value !== "object") {
    return {};
  }

  const normalized: Record<string, ProjectMemoryPolicy> = {};
  const legacyKeys = new Set<string>();
  for (const [rawProjectId, policy] of Object.entries(value)) {
    if (!policy || typeof policy !== "object") {
      continue;
    }

    const policyRecord = policy as {
      projectId?: unknown;
      projectName?: unknown;
      defaultScope?: unknown;
      consolidationMode?: unknown;
      protectedBranchPatterns?: unknown;
      protectedBranchBehavior?: unknown;
      updatedAt?: unknown;
    };

    const projectId = canonicalProjectId(rawProjectId);
    const normalizedProjectId = canonicalProjectId(
      typeof policyRecord.projectId === "string" && policyRecord.projectId.trim().length > 0
        ? policyRecord.projectId.trim()
        : projectId,
    );

    const defaultScope = PROJECT_POLICY_SCOPES.includes(
      policyRecord.defaultScope as (typeof PROJECT_POLICY_SCOPES)[number],
    )
      ? (policyRecord.defaultScope as (typeof PROJECT_POLICY_SCOPES)[number])
      : undefined;

    const consolidationMode = CONSOLIDATION_MODES.includes(
      policyRecord.consolidationMode as (typeof CONSOLIDATION_MODES)[number],
    )
      ? (policyRecord.consolidationMode as (typeof CONSOLIDATION_MODES)[number])
      : undefined;

    const protectedBranchBehavior = PROTECTED_BRANCH_BEHAVIORS.includes(
      policyRecord.protectedBranchBehavior as (typeof PROTECTED_BRANCH_BEHAVIORS)[number],
    )
      ? (policyRecord.protectedBranchBehavior as (typeof PROTECTED_BRANCH_BEHAVIORS)[number])
      : undefined;

    const protectedBranchPatterns = Array.isArray(policyRecord.protectedBranchPatterns)
      ? policyRecord.protectedBranchPatterns
          .filter((pattern): pattern is string => typeof pattern === "string")
          .map((pattern) => pattern.trim())
          .filter((pattern) => pattern.length > 0)
      : undefined;

    const candidate = {
      value: {
        projectId: normalizedProjectId,
        projectName:
          typeof policyRecord.projectName === "string" ? policyRecord.projectName : undefined,
        defaultScope,
        consolidationMode,
        protectedBranchPatterns,
        protectedBranchBehavior,
        updatedAt: typeof policyRecord.updatedAt === "string" ? policyRecord.updatedAt : "",
      },
      wasLegacyKey: projectId !== rawProjectId,
    };
    const existing = normalized[projectId];
    const winner = existing
      ? pickCollidingEntry({ value: existing, wasLegacyKey: legacyKeys.has(projectId) }, candidate)
      : candidate;
    normalized[projectId] = winner.value;
    if (winner.wasLegacyKey) {
      legacyKeys.add(projectId);
    } else {
      legacyKeys.delete(projectId);
    }
  }

  return normalized;
}

function normalizeProjectAttachments(value: unknown): Record<string, ProjectAttachmentConfig[]> {
  if (!value || typeof value !== "object") return {};

  const normalized: Record<string, ProjectAttachmentConfig[]> = {};
  for (const [rawProjectId, attachments] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(attachments)) continue;
    const projectId = canonicalProjectId(rawProjectId);
    const validAttachments: ProjectAttachmentConfig[] = [];
    for (const att of attachments) {
      if (!att || typeof att !== "object") continue;
      const a = att as Record<string, unknown>;
      if (typeof a.projectSlug !== "string" || !a.projectSlug.trim()) continue;
      if (typeof a.localPath !== "string" || !a.localPath.trim()) continue;

      const kind = a.kind === "document-source" ? "document-source" : "mnemonic-vault";
      const attachmentId =
        typeof a.attachmentId === "string" && a.attachmentId.trim()
          ? a.attachmentId.trim()
          : deriveLegacyAttachmentId(a.projectSlug.trim(), a.vaultFolder);
      if (!isSafeAttachmentId(attachmentId)) continue;
      // Derived above from the stored slug so legacy attachment ids stay stable.
      const canonicalSlug = attachmentSlug(canonicalProjectId(a.projectSlug.trim()));

      if (kind === "document-source") {
        const root =
          typeof a.root === "string" && a.root.trim() ? normalizeDocumentRoot(a.root.trim()) : ".";
        const include = Array.isArray(a.include)
          ? a.include
              .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
              .map((p) => p.trim())
          : ["**/*.md"];
        const exclude = Array.isArray(a.exclude)
          ? a.exclude.filter((p): p is string => typeof p === "string").map((p) => p.trim())
          : ["node_modules", ".git", "dist", "build", ".next", ".cache", "coverage"];
        const acceptedMediaTypes = Array.isArray(a.acceptedMediaTypes)
          ? a.acceptedMediaTypes
              .filter(
                (mt): mt is string =>
                  typeof mt === "string" &&
                  /^[a-z][a-z0-9.!#$&'*+\-.^_|~]+\/[a-z][a-z0-9.!#$&'*+\-.^_|~]+$/.test(mt.trim()),
              )
              .map((mt) => mt.trim().toLowerCase())
          : ["text/markdown"];

        const docConfig: DocumentSourceAttachmentConfig = {
          kind: "document-source",
          attachmentId,
          projectSlug: canonicalSlug,
          projectName:
            typeof a.projectName === "string" ? a.projectName.trim() : a.projectSlug.trim(),
          localPath: a.localPath.trim(),
          enabled: typeof a.enabled === "boolean" ? a.enabled : true,
          addedAt: typeof a.addedAt === "string" ? a.addedAt : "",
          updatedAt: typeof a.updatedAt === "string" ? a.updatedAt : "",
          root,
          include,
          exclude,
          acceptedMediaTypes:
            acceptedMediaTypes.length > 0 ? acceptedMediaTypes : ["text/markdown"],
        };
        validAttachments.push(docConfig);
      } else {
        const vaultFolder =
          typeof a.vaultFolder === "string" && a.vaultFolder.trim()
            ? a.vaultFolder.trim()
            : ".mnemonic";
        const branch = typeof a.branch === "string" ? a.branch : "main";
        const pushBranch = typeof a.pushBranch === "string" ? a.pushBranch.trim() : undefined;
        if (!isValidAttachmentVaultFolder(vaultFolder)) continue;
        if (![branch, pushBranch].every(isValidConfigBranch)) continue;

        const vaultConfig: MnemonicVaultAttachmentConfig = {
          kind: "mnemonic-vault",
          attachmentId,
          projectSlug: canonicalSlug,
          projectName:
            typeof a.projectName === "string" ? a.projectName.trim() : a.projectSlug.trim(),
          localPath: a.localPath.trim(),
          vaultFolder,
          enabled: typeof a.enabled === "boolean" ? a.enabled : true,
          branch,
          addedAt: typeof a.addedAt === "string" ? a.addedAt : "",
          updatedAt: typeof a.updatedAt === "string" ? a.updatedAt : "",
          branchTipHash: typeof a.branchTipHash === "string" ? a.branchTipHash : "",
          writable: typeof a.writable === "boolean" ? a.writable : false,
          pushBranch,
        };
        validAttachments.push(vaultConfig);
      }
    }
    if (validAttachments.length > 0) {
      normalized[projectId] = mergeAttachmentLists(normalized[projectId], validAttachments);
    }
  }
  return normalized;
}

function isValidConfigBranch(name: string | undefined): boolean {
  if (name === undefined || name === "") return true;
  return attemptSync("config:validate-attachment-branch", () => validateBranch(name)).ok;
}

function attachmentIdentityKey(attachment: ProjectAttachmentConfig): string {
  const location =
    attachment.kind === "document-source" ? attachment.localPath : attachment.vaultFolder;
  return `${attachment.kind}::${attachment.projectSlug}::${location}`;
}

/** Concatenate attachment lists from colliding legacy/canonical keys, keeping the first duplicate. */
function mergeAttachmentLists(
  existing: ProjectAttachmentConfig[] | undefined,
  incoming: ProjectAttachmentConfig[],
): ProjectAttachmentConfig[] {
  if (!existing) return incoming;
  const seen = new Set<string>();
  return [...existing, ...incoming].filter((attachment) => {
    const key = attachmentIdentityKey(attachment);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Derive a deterministic legacy attachment ID from project association, slug, and vault folder.
 * Used for legacy configs that don't have a persisted attachmentId.
 */
export function deriveLegacyAttachmentId(projectSlug: string, vaultFolder: unknown): string {
  const folder =
    typeof vaultFolder === "string" && vaultFolder.trim() ? vaultFolder.trim() : ".mnemonic";
  const raw = `${projectSlug}::${folder}`;
  // Simple hash to create a stable ID
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    const char = raw.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32bit integer
  }
  const hashStr = Math.abs(hash).toString(36).padStart(6, "0");
  return `legacy-${hashStr}`;
}

/**
 * Normalize a document root path: must be relative POSIX, reject absolute and parent traversal.
 */
function normalizeDocumentRoot(root: string): string {
  return isValidDocumentRoot(root) ? root : ".";
}

function normalizeMaxAttachments(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 5;
  return Math.min(20, Math.max(1, Math.floor(value)));
}

/**
 * Read the schema version from a vault's config.json.
 * Works for both main vault and project vaults.
 * Returns the default schema version if no config exists.
 */
export async function readVaultSchemaVersion(vaultPath: string): Promise<string> {
  const filePath = path.join(path.resolve(vaultPath), "config.json");
  const result = await attempt("config:read-schema", () => fs.readFile(filePath, "utf-8"));
  if (!result.ok) return defaultConfig.schemaVersion;
  const jsonResult = attemptSync("config:parse", () => JSON.parse(result.value));
  if (!jsonResult.ok) return defaultConfig.schemaVersion;
  const parsed = VaultSchemaVersionFragmentSchema.safeParse(jsonResult.value);
  return normalizeSchemaVersion(parsed.success ? parsed.data.schemaVersion : undefined);
}

/**
 * Read the schema version used to compute pending migrations.
 * A vault without config.json is treated as "0.0" so legacy project vaults
 * that never had a config are still migrated; every other reader keeps
 * readVaultSchemaVersion's default.
 */
export async function readVaultSchemaVersionForMigration(vaultPath: string): Promise<string> {
  const filePath = path.join(path.resolve(vaultPath), "config.json");
  const exists = await attempt("config:access-schema", () => fs.access(filePath));
  return exists.ok ? readVaultSchemaVersion(vaultPath) : "0.0";
}

/**
 * Write the schema version to a vault's config.json.
 * Preserves any existing fields in the file.
 */
export async function writeVaultSchemaVersion(
  vaultPath: string,
  schemaVersion: string,
): Promise<void> {
  const filePath = path.join(path.resolve(vaultPath), "config.json");
  let existing: Record<string, unknown> = {};
  const existingResult = await attempt("config:read-existing", () =>
    fs.readFile(filePath, "utf-8"),
  );
  if (existingResult.ok) {
    const jsonResult = attemptSync("config:parse", () => JSON.parse(existingResult.value));
    if (!jsonResult.ok) {
      throw new Error(unparseableConfigMessage(filePath, getErrorMessage(jsonResult.error)));
    }
    const parsed = ConfigJsonObjectSchema.safeParse(jsonResult.value);
    if (!parsed.success) {
      throw new Error(unparseableConfigMessage(filePath, "expected a JSON object"));
    }
    existing = parsed.data;
  } else {
    debugLog(
      "config:write-schema-version",
      `no existing config, starting fresh: ${getErrorMessage(existingResult.error)}`,
    );
  }
  existing.schemaVersion = normalizeSchemaVersion(schemaVersion);
  await writeConfigFileAtomically(filePath, existing);
}

function unparseableConfigMessage(filePath: string, reason: string): string {
  return `Refusing to write ${filePath}: the existing file is not valid JSON (${reason}). Fix or remove it and retry.`;
}

async function writeConfigFileAtomically(filePath: string, content: unknown): Promise<void> {
  await writeFileAtomically(filePath, JSON.stringify(content, null, 2) + "\n");
}

export class MnemonicConfigStore {
  readonly filePath: string;
  #cache: MnemonicConfig | null = null;
  #unparseableReason: string | null = null;
  #pendingWrites: Promise<unknown> = Promise.resolve();

  constructor(mainVaultPath: string) {
    this.filePath = path.join(path.resolve(mainVaultPath), "config.json");
  }

  async load(): Promise<MnemonicConfig> {
    return this.readAll();
  }

  async getProjectPolicy(projectId: string): Promise<ProjectMemoryPolicy | undefined> {
    const config = await this.readAll();
    return config.projectMemoryPolicies[projectId];
  }

  async getProjectIdentityOverride(
    projectId: string,
  ): Promise<ProjectIdentityOverride | undefined> {
    const config = await this.readAll();
    return config.projectIdentityOverrides[projectId];
  }

  async setProjectPolicy(policy: ProjectMemoryPolicy): Promise<void> {
    return this.serialized(async () => {
      const config = await this.readAll();
      config.projectMemoryPolicies[policy.projectId] = policy;
      await this.writeAll(config);
    });
  }

  async deleteProjectPolicy(projectId: string): Promise<void> {
    return this.serialized(async () => {
      const config = await this.readAll();
      if (!Object.hasOwn(config.projectMemoryPolicies, projectId)) {
        return;
      }
      delete config.projectMemoryPolicies[projectId];
      await this.writeAll(config);
    });
  }

  async setProjectIdentityOverride(
    projectId: string,
    override: ProjectIdentityOverride,
  ): Promise<void> {
    return this.serialized(async () => {
      const config = await this.readAll();
      config.projectIdentityOverrides[projectId] = override;
      await this.writeAll(config);
    });
  }

  async setSchemaVersion(schemaVersion: string): Promise<void> {
    return this.serialized(async () => {
      const config = await this.readAll();
      config.schemaVersion = normalizeSchemaVersion(schemaVersion);
      await this.writeAll(config);
    });
  }

  async getProjectAttachments(projectId: string): Promise<ProjectAttachmentConfig[]> {
    const config = await this.readAll();
    return config.projectAttachments[projectId] ?? [];
  }

  async setProjectAttachments(
    projectId: string,
    attachments: ProjectAttachmentConfig[],
  ): Promise<void> {
    return this.serialized(async () => {
      const config = await this.readAll();
      config.projectAttachments[projectId] = attachments;
      await this.writeAll(config);
    });
  }

  async getMaxAttachmentsPerProject(): Promise<number> {
    const config = await this.readAll();
    return config.maxAttachmentsPerProject;
  }

  async setMaxAttachmentsPerProject(max: number): Promise<void> {
    return this.serialized(async () => {
      const config = await this.readAll();
      config.maxAttachmentsPerProject = normalizeMaxAttachments(max);
      await this.writeAll(config);
    });
  }

  private serialized(task: () => Promise<void>): Promise<void> {
    const run = this.#pendingWrites.then(task);
    this.#pendingWrites = attempt("config:write-queue", () => run);
    return run;
  }

  invalidateCache(): void {
    this.#cache = null;
  }

  private async readAll(): Promise<MnemonicConfig> {
    if (this.#cache) {
      return this.#cache;
    }

    let config: MnemonicConfig;
    this.#unparseableReason = null;
    const readResult = await attempt("config:read", () => fs.readFile(this.filePath, "utf-8"));
    if (readResult.ok) {
      const jsonResult = attemptSync("config:parse", () => JSON.parse(readResult.value));
      if (!jsonResult.ok) {
        this.#unparseableReason = getErrorMessage(jsonResult.error);
      }
      const parsed = jsonResult.ok
        ? MnemonicConfigRawSchema.safeParse(jsonResult.value)
        : { success: false as const, data: undefined };
      const data = parsed.success ? parsed.data : {};
      config = {
        schemaVersion: normalizeSchemaVersion(data.schemaVersion),
        reindexEmbedConcurrency: normalizeConcurrency(data.reindexEmbedConcurrency),
        mutationPushMode: normalizeMutationPushMode(data.mutationPushMode),
        projectMemoryPolicies: normalizeProjectMemoryPolicies(data.projectMemoryPolicies),
        projectIdentityOverrides: normalizeProjectIdentityOverrides(data.projectIdentityOverrides),
        projectAttachments: normalizeProjectAttachments(data.projectAttachments),
        maxAttachmentsPerProject: normalizeMaxAttachments(data.maxAttachmentsPerProject),
      };
    } else {
      debugLog("config:read", `failed, returning defaults: ${getErrorMessage(readResult.error)}`);
      // Deep copy: setters mutate the cached object and must not leak into defaultConfig.
      config = structuredClone(defaultConfig);
    }

    this.#cache ??= config;
    return this.#cache;
  }

  private async writeAll(config: MnemonicConfig): Promise<void> {
    if (this.#unparseableReason !== null) {
      // Setters mutate the cached object; drop it so a refused write is not visible in memory.
      this.#cache = null;
      throw new Error(unparseableConfigMessage(this.filePath, this.#unparseableReason));
    }
    await writeConfigFileAtomically(this.filePath, config);
    this.#cache = config;
  }
}

const VaultSchemaVersionFragmentSchema = z.object({
  schemaVersion: z.unknown().optional(),
});

const ConfigJsonObjectSchema = z.record(z.string(), z.unknown());

const MnemonicConfigRawSchema = z
  .object({
    schemaVersion: z.unknown().optional(),
    reindexEmbedConcurrency: z.unknown().optional(),
    mutationPushMode: z.unknown().optional(),
    projectMemoryPolicies: z.unknown().optional(),
    projectIdentityOverrides: z.unknown().optional(),
    projectAttachments: z.unknown().optional(),
    maxAttachmentsPerProject: z.unknown().optional(),
  })
  .passthrough();
