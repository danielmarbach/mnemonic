import fs from "fs/promises";
import path from "path";
import { parseFrontmatter } from "./frontmatter.js";

import { getErrorMessage, debugLog } from "./error-utils.js";
import {
  MigrationAlreadyRegisteredError,
  UnknownMigrationError,
  InvalidSchemaVersionError,
} from "./domain-errors.js";

import type { Vault, VaultManager } from "./vault.js";
import type { Note } from "./storage.js";
import {
  deriveLegacyAttachmentId,
  readVaultSchemaVersionForMigration,
  writeVaultSchemaVersion,
} from "./config.js";
import { canonicalProjectId, pickCollidingEntry } from "./project.js";

export interface MigrationResult {
  notesProcessed: number;
  notesModified: number;
  /** True when the migration rewrote (or, in dry-run, would rewrite) config.json. */
  configModified: boolean;
  modifiedNoteIds: string[];
  errors: Array<{ noteId: string; error: string }>;
  warnings: string[];
}

/**
 * All migrations MUST be idempotent: running a migration on an already-migrated
 * vault must produce `notesModified: 0` with no errors. This is required because:
 *
 * - Project vaults shared across teams may be migrated independently of the
 *   main vault's schema version, causing the same migration to run again.
 * - Vaults can be migrated in different sessions or by different collaborators,
 *   so a later run may revisit work that already completed elsewhere.
 * - Partial failures leave some notes migrated; re-running must not corrupt them.
 *
 * Use `assertMigrationIdempotent` from tests/migration-helpers.ts to verify.
 */
export interface Migration {
  name: string;
  description: string;
  minSchemaVersion?: string;
  maxSchemaVersion?: string;
  run(vault: Vault, dryRun: boolean): Promise<MigrationResult>;
}

export class Migrator {
  private migrations: Map<string, Migration> = new Map();
  private vaultLocks = new Map<string, Promise<void>>();

  constructor(private vaultManager: VaultManager) {
    this.registerBuiltInMigrations();
  }

  registerMigration(migration: Migration): void {
    if (this.migrations.has(migration.name)) {
      throw new MigrationAlreadyRegisteredError(migration.name);
    }

    if (!migration.minSchemaVersion && !migration.maxSchemaVersion) {
      console.error(
        `[migration] Warning: ${migration.name} has no version constraints and will run on every invocation.`,
      );
    }

    this.migrations.set(migration.name, migration);
  }

  listAvailableMigrations(): Migration[] {
    return Array.from(this.migrations.values());
  }

  async getPendingMigrations(
    currentSchemaVersion: string,
    targetSchemaVersion?: string,
  ): Promise<Migration[]> {
    const all = this.listAvailableMigrations();
    const current = this.parseVersion(currentSchemaVersion);
    const target = targetSchemaVersion ? this.parseVersion(targetSchemaVersion) : undefined;

    const pending = all.filter((mig) => {
      // Primary filter: maxSchemaVersion means "this migration upgrades TO this version"
      // Run if current < max, don't run if current >= max
      if (mig.maxSchemaVersion) {
        const max = this.parseVersion(mig.maxSchemaVersion);
        if (target && this.compareVersions(max, target) > 0) return false;
        if (this.compareVersions(current, max) >= 0) return false;
        return true;
      }

      // If no max, check min: minSchemaVersion means "this migration was introduced at this version"
      // Run if current < min (haven't reached that version yet)
      if (mig.minSchemaVersion) {
        const min = this.parseVersion(mig.minSchemaVersion);
        if (target && this.compareVersions(min, target) > 0) return false;
        if (this.compareVersions(current, min) < 0) return true;
        return false;
      }

      // No version constraints, always run
      return true;
    });

    // Sort by target version so migrations execute in schema-version order
    // regardless of registration sequence. Unbounded migrations run last.
    return pending.sort((a, b) => {
      const aVer = a.maxSchemaVersion ?? a.minSchemaVersion;
      const bVer = b.maxSchemaVersion ?? b.minSchemaVersion;
      if (!aVer && !bVer) return 0;
      if (!aVer) return 1;
      if (!bVer) return -1;
      return this.compareVersions(this.parseVersion(aVer), this.parseVersion(bVer));
    });
  }

  async runMigration(
    migrationName: string,
    options: { dryRun: boolean; backup?: boolean; cwd?: string },
  ): Promise<{ results: Map<string, MigrationResult>; vaultsProcessed: number }> {
    const migration = this.migrations.get(migrationName);
    if (!migration) {
      throw new UnknownMigrationError(migrationName);
    }

    const vaults: Vault[] = [];
    if (options.cwd) {
      const projectVault = await this.vaultManager.getProjectVaultIfExists(options.cwd);
      if (projectVault) vaults.push(projectVault);
    } else {
      vaults.push(...this.vaultManager.allKnownVaults());
    }

    const results = new Map<string, MigrationResult>();

    for (const vault of vaults) {
      const result = await this.withVaultLock(vault.storage.vaultPath, async () => {
        const migrationResult = await this.runMigrationAtomically(vault, migration, options.dryRun);

        if (!options.dryRun && migrationResult.errors.length === 0) {
          const currentSchemaVersion = await readVaultSchemaVersionForMigration(
            vault.storage.vaultPath,
          );
          const earlierPending = await this.getEarlierPendingMigrations(
            currentSchemaVersion,
            migration,
          );
          const nextSchemaVersion =
            earlierPending.length > 0
              ? currentSchemaVersion
              : this.getLatestSchemaVersion(currentSchemaVersion, [migration]);

          if (earlierPending.length > 0) {
            migrationResult.warnings.push(
              `Schema version stays at ${currentSchemaVersion} because earlier migrations are still pending: ${earlierPending.map((pending) => pending.name).join(", ")}`,
            );
          }
          const filesToCommit = new Set(
            migrationResult.modifiedNoteIds.map((id) => `${vault.notesRelDir}/${id}.md`),
          );

          if (migrationResult.configModified) {
            filesToCommit.add(getConfigPathForVault(vault));
          }

          if (nextSchemaVersion !== currentSchemaVersion) {
            await writeVaultSchemaVersion(vault.storage.vaultPath, nextSchemaVersion);
            filesToCommit.add(getConfigPathForVault(vault));
          }

          if (filesToCommit.size > 0) {
            const commitMessage = [
              `migrate: ${migrationName}`,
              "",
              `- Modified: ${migrationResult.notesModified} note(s)`,
              `- Processed: ${migrationResult.notesProcessed} note(s)`,
              `- Schema: ${currentSchemaVersion} -> ${nextSchemaVersion}`,
            ].join("\n");

            try {
              await vault.git.commit(commitMessage, [...filesToCommit]);
              await vault.git.push();
            } catch (err) {
              console.error(`[migration] Failed to commit for ${vault.storage.vaultPath}: ${err}`);
              migrationResult.warnings.push(`Auto-commit failed: ${getErrorMessage(err)}`);
            }
          }
        }

        return migrationResult;
      });

      results.set(vault.storage.vaultPath, result);
    }

    return { results, vaultsProcessed: vaults.length };
  }

  async runAllPending(options: { dryRun: boolean; backup?: boolean; cwd?: string }): Promise<{
    migrationResults: Map<string, { migration: string; result: MigrationResult }[]>;
    vaultsProcessed: number;
  }> {
    const vaults: Vault[] = [];
    if (options.cwd) {
      const projectVault = await this.vaultManager.getProjectVaultIfExists(options.cwd);
      if (projectVault) vaults.push(projectVault);
    } else {
      vaults.push(...this.vaultManager.allKnownVaults());
    }

    const migrationResults = new Map<string, { migration: string; result: MigrationResult }[]>();

    for (const vault of vaults) {
      const vaultResults = await this.withVaultLock(vault.storage.vaultPath, async () => {
        const vaultVersion = await readVaultSchemaVersionForMigration(vault.storage.vaultPath);
        const pending = await this.getPendingMigrations(vaultVersion);
        if (pending.length === 0) return null;

        const lockedVaultResults: { migration: string; result: MigrationResult }[] = [];
        const filesToCommit = new Set<string>();
        let hasErrors = false;

        if (!options.dryRun) {
          await vault.storage.beginAtomicNotesWrite();
        }

        try {
          for (const migration of pending) {
            const result = await migration.run(vault, options.dryRun);
            lockedVaultResults.push({ migration: migration.name, result });

            if (!options.dryRun && result.notesModified > 0) {
              for (const noteId of result.modifiedNoteIds) {
                filesToCommit.add(`${vault.notesRelDir}/${noteId}.md`);
              }
            }

            if (!options.dryRun && result.configModified) {
              filesToCommit.add(getConfigPathForVault(vault));
            }

            if (result.errors.length > 0) hasErrors = true;
          }

          if (!options.dryRun) {
            if (hasErrors) {
              await vault.storage.rollbackAtomicNotesWrite();
            } else {
              await vault.storage.commitAtomicNotesWrite();
            }
          }
        } catch (err) {
          if (!options.dryRun) {
            await vault.storage.rollbackAtomicNotesWrite();
          }
          throw err;
        }

        if (!options.dryRun && pending.length > 0) {
          if (!hasErrors) {
            const nextSchemaVersion = this.getLatestSchemaVersion(vaultVersion, pending);
            if (nextSchemaVersion !== vaultVersion) {
              await writeVaultSchemaVersion(vault.storage.vaultPath, nextSchemaVersion);
              filesToCommit.add(getConfigPathForVault(vault));
            }

            if (filesToCommit.size > 0) {
              const commitMessage = [
                "migrate: apply pending migrations",
                "",
                `- Migrations: ${pending.map((migration) => migration.name).join(", ")}`,
                `- Schema: ${vaultVersion} -> ${nextSchemaVersion}`,
              ].join("\n");

              try {
                await vault.git.commit(commitMessage, [...filesToCommit]);
                await vault.git.push();
              } catch (err) {
                const message = `Auto-commit failed: ${getErrorMessage(err)}`;
                console.error(
                  `[migration] Failed to commit for ${vault.storage.vaultPath}: ${err}`,
                );
                for (const { result } of lockedVaultResults) {
                  result.warnings.push(message);
                }
              }
            }
          } else if (filesToCommit.size > 0) {
            const warning =
              "Schema version not advanced because one or more migrations reported errors; staged note updates were rolled back.";
            for (const { result } of lockedVaultResults) {
              result.warnings.push(warning);
            }
            console.error(`[migration] ${vault.storage.vaultPath}: ${warning}`);
          }
        }

        return lockedVaultResults;
      });

      if (vaultResults) {
        migrationResults.set(vault.storage.vaultPath, vaultResults);
      }
    }

    return { migrationResults, vaultsProcessed: vaults.length };
  }

  private registerBuiltInMigrations(): void {
    this.registerMigration(createV010BackfillMemoryVersionMigration());
    this.registerMigration(createV011BackfillLifecycleMigration());
    this.registerMigration(createV014NormalizeAttachmentConfigMigration());
    this.registerMigration(createV015NormalizeProjectIdsMigration());
  }

  private parseVersion(version: string): number[] {
    if (!/^\d+(\.\d+)*$/.test(version)) {
      throw new InvalidSchemaVersionError(version);
    }

    return version.split(".").map((n) => parseInt(n, 10));
  }

  private compareVersions(a: number[], b: number[]): number {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const aPart = a[i] || 0;
      const bPart = b[i] || 0;
      if (aPart !== bPart) return aPart - bPart;
    }
    return 0;
  }

  private async getEarlierPendingMigrations(
    currentSchemaVersion: string,
    migration: Migration,
  ): Promise<Migration[]> {
    const targetVersion = migration.maxSchemaVersion ?? migration.minSchemaVersion;
    if (!targetVersion) return [];

    const target = this.parseVersion(targetVersion);
    const pending = await this.getPendingMigrations(currentSchemaVersion);
    return pending.filter((other) => {
      const otherVersion = other.maxSchemaVersion ?? other.minSchemaVersion;
      return (
        other.name !== migration.name &&
        otherVersion !== undefined &&
        this.compareVersions(this.parseVersion(otherVersion), target) < 0
      );
    });
  }

  private getLatestSchemaVersion(currentSchemaVersion: string, migrations: Migration[]): string {
    let latest = currentSchemaVersion;

    for (const migration of migrations) {
      const candidate = migration.maxSchemaVersion ?? migration.minSchemaVersion;
      if (!candidate) {
        continue;
      }

      if (this.compareVersions(this.parseVersion(candidate), this.parseVersion(latest)) > 0) {
        latest = candidate;
      }
    }

    return latest;
  }

  private async withVaultLock<T>(vaultPath: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.vaultLocks.get(vaultPath) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.vaultLocks.set(vaultPath, tail);

    await previous;

    try {
      return await operation();
    } finally {
      release();
      if (this.vaultLocks.get(vaultPath) === tail) {
        this.vaultLocks.delete(vaultPath);
      }
    }
  }

  private async runMigrationAtomically(
    vault: Vault,
    migration: Migration,
    dryRun: boolean,
  ): Promise<MigrationResult> {
    if (dryRun) {
      return migration.run(vault, true);
    }

    await vault.storage.beginAtomicNotesWrite();

    try {
      const result = await migration.run(vault, false);
      if (result.errors.length > 0) {
        await vault.storage.rollbackAtomicNotesWrite();
        if (result.notesModified > 0) {
          result.warnings.push(
            "Atomic migration rollback applied; note changes were not flushed to disk.",
          );
        }
        return result;
      }

      await vault.storage.commitAtomicNotesWrite();
      return result;
    } catch (err) {
      await vault.storage.rollbackAtomicNotesWrite();
      throw err;
    }
  }
}

function getConfigPathForVault(vault: Vault): string {
  return path.join(path.dirname(vault.notesRelDir), "config.json");
}

function createV010BackfillMemoryVersionMigration(): Migration {
  return {
    name: "v0.1.0-backfill-memory-versions",
    description: "Adds memoryVersion: 1 to all notes that lack a version marker",
    minSchemaVersion: "0.0",
    maxSchemaVersion: "1.0",
    async run(vault, dryRun): Promise<MigrationResult> {
      const result: MigrationResult = {
        notesProcessed: 0,
        notesModified: 0,
        configModified: false,
        modifiedNoteIds: [],
        errors: [],
        warnings: [],
      };

      const notes = await vault.storage.listNotes();
      result.notesProcessed = notes.length;

      for (const note of notes) {
        try {
          if (note.memoryVersion === undefined || note.memoryVersion === 0) {
            result.notesModified++;
            result.modifiedNoteIds.push(note.id);

            if (!dryRun) {
              const updatedNote: Note = {
                ...note,
                memoryVersion: 1,
              };
              await vault.storage.writeNote(updatedNote);
            }
          }
        } catch (err) {
          debugLog("migration:backfill-version", `note ${note.id}: ${getErrorMessage(err)}`);
          result.errors.push({
            noteId: note.id,
            error: getErrorMessage(err),
          });
        }
      }

      return result;
    },
  };
}

function createV011BackfillLifecycleMigration(): Migration {
  return {
    name: "v0.1.1-backfill-note-lifecycle",
    description: "Adds lifecycle: permanent to notes that lack a lifecycle marker",
    minSchemaVersion: "1.0",
    maxSchemaVersion: "1.1",
    async run(vault, dryRun): Promise<MigrationResult> {
      const result: MigrationResult = {
        notesProcessed: 0,
        notesModified: 0,
        configModified: false,
        modifiedNoteIds: [],
        errors: [],
        warnings: [],
      };

      const notes = await vault.storage.listNotes();
      result.notesProcessed = notes.length;

      for (const note of notes) {
        try {
          const notePath = path.join(vault.storage.notesDir, `${note.id}.md`);
          const raw = await fs.readFile(notePath, "utf-8");
          const parsed = parseFrontmatter(raw);
          if (
            parsed.data["lifecycle"] === "temporary" ||
            parsed.data["lifecycle"] === "permanent"
          ) {
            continue;
          }

          result.notesModified++;
          result.modifiedNoteIds.push(note.id);

          if (!dryRun) {
            await vault.storage.writeNote({
              ...note,
              lifecycle: "permanent",
            });
          }
        } catch (err) {
          debugLog("migration:backfill-lifecycle", `note ${note.id}: ${getErrorMessage(err)}`);
          result.errors.push({
            noteId: note.id,
            error: getErrorMessage(err),
          });
        }
      }

      return result;
    },
  };
}

function createV014NormalizeAttachmentConfigMigration(): Migration {
  return {
    name: "v0.1.4-normalize-attachment-config",
    description: "Adds kind and attachmentId to legacy attachment configs in config.json",
    minSchemaVersion: "1.3",
    maxSchemaVersion: "1.4",
    async run(vault, dryRun): Promise<MigrationResult> {
      const result: MigrationResult = {
        notesProcessed: 0,
        notesModified: 0,
        configModified: false,
        modifiedNoteIds: [],
        errors: [],
        warnings: [],
      };

      // This migration operates on config.json, not notes
      const fullConfigPath = path.join(vault.storage.vaultPath, "config.json");

      try {
        const raw = await fs.readFile(fullConfigPath, "utf-8");
        const config = JSON.parse(raw) as Record<string, unknown>;

        const projectAttachments = config.projectAttachments as
          Record<string, unknown[]> | undefined;
        if (!projectAttachments || typeof projectAttachments !== "object") {
          return result;
        }

        let modified = false;
        for (const [, attachments] of Object.entries(projectAttachments)) {
          if (!Array.isArray(attachments)) continue;

          for (let i = 0; i < attachments.length; i++) {
            const att = attachments[i] as Record<string, unknown> | undefined;
            if (!att || typeof att !== "object") continue;

            // Add kind if missing
            if (!att.kind) {
              att.kind = "mnemonic-vault";
              modified = true;
            }

            // Add attachmentId if missing
            if (
              !att.attachmentId ||
              typeof att.attachmentId !== "string" ||
              !att.attachmentId.trim()
            ) {
              const slug = typeof att.projectSlug === "string" ? att.projectSlug : "";
              const folder =
                typeof att.vaultFolder === "string" && att.vaultFolder.trim()
                  ? att.vaultFolder.trim()
                  : ".mnemonic";
              const raw = `${slug}::${folder}`;
              let hash = 0;
              for (let j = 0; j < raw.length; j++) {
                const char = raw.charCodeAt(j);
                hash = (hash << 5) - hash + char;
                hash = hash & hash;
              }
              const hashStr = Math.abs(hash).toString(36).padStart(6, "0");
              att.attachmentId = `legacy-${hashStr}`;
              modified = true;
            }
          }
        }

        if (modified) {
          result.configModified = true;
          if (!dryRun) {
            await fs.writeFile(fullConfigPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
          }
        }

        result.notesProcessed = 1; // config.json processed
      } catch (err) {
        if (isMissingFileError(err)) return result;
        const message = getErrorMessage(err);
        debugLog("migration:normalize-attachment-config", `failed: ${message}`);
        result.errors.push({ noteId: "config.json", error: message });
      }

      return result;
    },
  };
}

type JsonRecord = Record<string, unknown>;

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
}

function attachmentIdentityKey(attachment: JsonRecord): string {
  const location =
    attachment["kind"] === "document-source" ? attachment["localPath"] : attachment["vaultFolder"];
  return `${String(attachment["kind"])}::${String(attachment["projectSlug"])}::${String(location)}`;
}

/** Rewrite the id-keyed maps of a main-vault config.json in place; returns the number of changed entries. */
function canonicalizeConfigProjectIds(config: JsonRecord): number {
  let changes = 0;

  for (const section of ["projectMemoryPolicies", "projectIdentityOverrides"] as const) {
    const entries = config[section];
    if (!isJsonRecord(entries)) continue;

    const rewritten: JsonRecord = {};
    const legacyKeys = new Set<string>();
    for (const [rawKey, entry] of Object.entries(entries)) {
      const key = canonicalProjectId(rawKey);
      let value = entry;
      if (section === "projectMemoryPolicies" && isJsonRecord(entry)) {
        const innerId = entry["projectId"];
        if (typeof innerId === "string" && canonicalProjectId(innerId) !== innerId) {
          value = { ...entry, projectId: canonicalProjectId(innerId) };
          changes++;
        }
      }

      if (key !== rawKey) changes++;
      const candidate = { value: isJsonRecord(value) ? value : {}, wasLegacyKey: key !== rawKey };
      const existing = rewritten[key];
      if (existing === undefined) {
        rewritten[key] = value;
        if (candidate.wasLegacyKey) legacyKeys.add(key);
        continue;
      }

      const winner = pickCollidingEntry(
        { value: isJsonRecord(existing) ? existing : {}, wasLegacyKey: legacyKeys.has(key) },
        candidate,
      );
      rewritten[key] = winner.value === candidate.value ? value : existing;
      if (winner.wasLegacyKey) legacyKeys.add(key);
      else legacyKeys.delete(key);
    }
    config[section] = rewritten;
  }

  const attachmentsByProject = config["projectAttachments"];
  if (isJsonRecord(attachmentsByProject)) {
    const rewritten: JsonRecord = {};
    for (const [rawKey, attachments] of Object.entries(attachmentsByProject)) {
      const key = canonicalProjectId(rawKey);
      if (key !== rawKey) changes++;
      if (!Array.isArray(attachments)) {
        rewritten[key] = attachments;
        continue;
      }

      const canonicalAttachments = attachments.map((attachment: unknown) => {
        if (!isJsonRecord(attachment) || typeof attachment["projectSlug"] !== "string") {
          return attachment;
        }
        const slug = attachment["projectSlug"];
        const canonicalSlug = canonicalProjectId(slug);
        if (canonicalSlug === slug) return attachment;

        changes++;
        const hasAttachmentId =
          typeof attachment["attachmentId"] === "string" && attachment["attachmentId"].trim();
        // Keep the id derived from the stored slug stable across the slug rewrite.
        return {
          ...attachment,
          projectSlug: canonicalSlug,
          ...(hasAttachmentId
            ? {}
            : { attachmentId: deriveLegacyAttachmentId(slug, attachment["vaultFolder"]) }),
        };
      });

      const existing = rewritten[key];
      if (!Array.isArray(existing)) {
        rewritten[key] = canonicalAttachments;
        continue;
      }

      const seen = new Set<string>();
      rewritten[key] = [...existing, ...canonicalAttachments].filter((attachment: unknown) => {
        if (!isJsonRecord(attachment)) return true;
        const identity = attachmentIdentityKey(attachment);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      });
    }
    config["projectAttachments"] = rewritten;
  }

  return changes;
}

function createV015NormalizeProjectIdsMigration(): Migration {
  return {
    name: "v0.1.5-normalize-project-ids",
    description:
      "Rewrites legacy scheme-prefixed project ids (https-github-com-…) to canonical ids in notes and config.json",
    minSchemaVersion: "1.4",
    maxSchemaVersion: "1.5",
    async run(vault, dryRun): Promise<MigrationResult> {
      const result: MigrationResult = {
        notesProcessed: 0,
        notesModified: 0,
        configModified: false,
        modifiedNoteIds: [],
        errors: [],
        warnings: [],
      };

      const configPath = path.join(vault.storage.vaultPath, "config.json");
      let config: JsonRecord | undefined;
      try {
        const parsedConfig: unknown = JSON.parse(await fs.readFile(configPath, "utf-8"));
        if (!isJsonRecord(parsedConfig)) {
          throw new Error("expected a JSON object");
        }
        config = parsedConfig;
      } catch (err) {
        if (!isMissingFileError(err)) {
          const message = getErrorMessage(err);
          debugLog("migration:normalize-project-ids", `config.json: ${message}`);
          result.errors.push({ noteId: "config.json", error: message });
          return result;
        }
      }

      const notes = await vault.storage.listNotes();
      result.notesProcessed = notes.length;

      for (const note of notes) {
        try {
          const raw = await fs.readFile(
            path.join(vault.storage.notesDir, `${note.id}.md`),
            "utf-8",
          );
          const storedProject = parseFrontmatter(raw).data["project"];
          if (
            typeof storedProject !== "string" ||
            canonicalProjectId(storedProject) === storedProject
          ) {
            continue;
          }

          result.notesModified++;
          result.modifiedNoteIds.push(note.id);

          if (!dryRun) {
            // parseNote already canonicalized note.project; updatedAt is carried over unchanged.
            await vault.storage.writeNote(note);
          }
        } catch (err) {
          debugLog("migration:normalize-project-ids", `note ${note.id}: ${getErrorMessage(err)}`);
          result.errors.push({
            noteId: note.id,
            error: getErrorMessage(err),
          });
        }
      }

      if (config && result.errors.length === 0) {
        const configChanges = canonicalizeConfigProjectIds(config);
        if (configChanges > 0) {
          result.configModified = true;
          if (!dryRun) {
            try {
              await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
            } catch (err) {
              const message = getErrorMessage(err);
              debugLog("migration:normalize-project-ids", `config.json write: ${message}`);
              result.errors.push({ noteId: "config.json", error: message });
            }
          }
        }
      }

      return result;
    },
  };
}
