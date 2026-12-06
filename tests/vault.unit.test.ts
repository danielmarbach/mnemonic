import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  VaultManager,
  type MnemonicVaultAttachmentConfig,
  type ProjectAttachmentConfig,
} from "../src/vault.js";
import { Migrator } from "../src/migration.js";
import { MnemonicConfigStore } from "../src/config.js";
import {
  readVaultSchemaVersion,
  readVaultSchemaVersionForMigration,
  writeVaultSchemaVersion,
} from "../src/config.js";
import { warnAboutPendingMigrationsOnStartup } from "../src/startup.js";
import type { ServerContext } from "../src/server-context.js";
import { Storage, type Note, type EmbeddingRecord } from "../src/storage.js";
import type { MemoryId, ISO8601DateString } from "../src/brands.js";
import * as fs from "fs/promises";
import * as path from "path";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { simpleGit } from "simple-git";

const execFileAsync = promisify(execFile);

describe("VaultManager", () => {
  let tempDir: string;
  let mainVaultPath: string;
  let vaultManager: VaultManager;
  let originalDisableGit: string | undefined;

  beforeEach(async () => {
    originalDisableGit = process.env.DISABLE_GIT;
    process.env.DISABLE_GIT = "true";
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mnemonic-vault-test-"));
    mainVaultPath = path.join(tempDir, "main-vault");
    await fs.mkdir(mainVaultPath, { recursive: true });

    vaultManager = new VaultManager(mainVaultPath);
    await vaultManager.initMain();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    if (originalDisableGit === undefined) {
      delete process.env.DISABLE_GIT;
    } else {
      process.env.DISABLE_GIT = originalDisableGit;
    }
  });

  describe("Main Vault Initialization", () => {
    it("should initialize main vault with correct structure", async () => {
      expect(vaultManager.main).toBeTruthy();
      expect(vaultManager.main.provenance).toBe("main");
      expect(vaultManager.main.notesRelDir).toBe("notes");

      // Check directories created
      const notesDir = path.join(mainVaultPath, "notes");
      const embeddingsDir = path.join(mainVaultPath, "embeddings");

      const notesExists = await fs
        .stat(notesDir)
        .then(() => true)
        .catch(() => false);
      const embeddingsExists = await fs
        .stat(embeddingsDir)
        .then(() => true)
        .catch(() => false);

      expect(notesExists).toBe(true);
      expect(embeddingsExists).toBe(true);
    });

    it("should create .gitignore file", async () => {
      const gitignorePath = path.join(mainVaultPath, ".gitignore");
      const content = await fs.readFile(gitignorePath, "utf-8");

      expect(content).toContain("embeddings/");
    });

    it("records the current schema version when creating a new main vault", async () => {
      expect(await readVaultSchemaVersion(mainVaultPath)).toBe("1.5");
      const raw = await fs.readFile(path.join(mainVaultPath, "config.json"), "utf-8");
      expect(JSON.parse(raw)).toEqual({ schemaVersion: "1.5" });
    });

    it("reports no pending migrations on startup for a new main vault", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        await warnAboutPendingMigrationsOnStartup({
          vaultManager,
          migrator: new Migrator(vaultManager),
        } as unknown as ServerContext);

        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("leaves an existing main vault with notes but no config.json pending", async () => {
      const legacyVaultPath = path.join(tempDir, "legacy-main-vault");
      const legacyStorage = new Storage(legacyVaultPath);
      await legacyStorage.init();
      await legacyStorage.writeNote({
        id: "legacy-main-note" as MemoryId,
        title: "Legacy Main Note",
        content: "Written before config.json existed",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      });

      const legacyManager = new VaultManager(legacyVaultPath);
      await legacyManager.initMain();

      await expect(fs.access(path.join(legacyVaultPath, "config.json"))).rejects.toThrow();
      expect(await readVaultSchemaVersionForMigration(legacyVaultPath)).toBe("0.0");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await warnAboutPendingMigrationsOnStartup({
          vaultManager: legacyManager,
          migrator: new Migrator(legacyManager),
        } as unknown as ServerContext);

        expect(errorSpy).toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("commits the schema version when creating a new main vault with git enabled", async () => {
      delete process.env.DISABLE_GIT;
      const gitMainPath = path.join(tempDir, "git-main-vault");
      await fs.mkdir(gitMainPath, { recursive: true });
      const git = simpleGit(gitMainPath);
      await git.init();
      await git.addConfig("user.email", "test@example.com");
      await git.addConfig("user.name", "Test");
      await git.addConfig("commit.gpgsign", "false");
      const gitManager = new VaultManager(gitMainPath);
      await gitManager.initMain();

      const log = await git.log();
      expect(log.all.map((entry) => entry.message)).toContain(
        "config(init): record vault schema version 1.5",
      );
      expect((await git.status()).files.map((f) => f.path)).not.toContain("config.json");

      process.env.DISABLE_GIT = "true";
    });
  });

  describe("Project Vault Detection", () => {
    it("should detect project vault when .mnemonic exists", async () => {
      // Create a fake project with git
      const projectDir = path.join(tempDir, "project-a");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project A");

      // Should not detect vault yet (no .mnemonic)
      const vaultBefore = await vaultManager.getProjectVaultIfExists(projectDir);
      expect(vaultBefore).toBeNull();

      // Create .mnemonic directory
      const mnemonicDir = path.join(projectDir, ".mnemonic");
      await fs.mkdir(mnemonicDir, { recursive: true });
      await fs.writeFile(path.join(mnemonicDir, ".gitignore"), "embeddings/\n");

      // Now should detect
      const vaultAfter = await vaultManager.getProjectVaultIfExists(projectDir);
      expect(vaultAfter).toBeTruthy();
      expect(vaultAfter!.provenance).toBe("project-local");
    });

    it("should create project vault with getOrCreateProjectVault", async () => {
      const projectDir = path.join(tempDir, "project-b");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project B");

      // Vault doesn't exist yet
      const existsBefore = await vaultManager.getProjectVaultIfExists(projectDir);
      expect(existsBefore).toBeNull();

      // Create it
      const vault = await vaultManager.getOrCreateProjectVault(projectDir);
      expect(vault).toBeTruthy();
      expect(vault!.provenance).toBe("project-local");
      expect(vault!.notesRelDir).toBe(".mnemonic/notes");

      // Should exist now
      const existsAfter = await vaultManager.getProjectVaultIfExists(projectDir);
      expect(existsAfter).toBeTruthy();
      expect(existsAfter!.storage.vaultPath).toBe(vault!.storage.vaultPath);
    });

    it("records the current schema version when creating a new project vault", async () => {
      const projectDir = path.join(tempDir, "project-schema");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Project Schema");

      const vault = await vaultManager.getOrCreateProjectVault(projectDir);

      expect(vault).toBeTruthy();
      expect(await readVaultSchemaVersion(vault!.storage.vaultPath)).toBe("1.5");
      const raw = await fs.readFile(path.join(projectDir, ".mnemonic", "config.json"), "utf-8");
      expect(JSON.parse(raw)).toEqual({ schemaVersion: "1.5" });
    });

    it("reports no pending migrations on startup for a newly created project vault", async () => {
      const projectDir = path.join(tempDir, "project-startup");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Project Startup");
      await writeVaultSchemaVersion(mainVaultPath, "1.5");
      await vaultManager.getOrCreateProjectVault(projectDir);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        await warnAboutPendingMigrationsOnStartup({
          vaultManager,
          migrator: new Migrator(vaultManager),
        } as unknown as ServerContext);

        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("leaves an existing project vault without config.json pending for migration", async () => {
      const projectDir = path.join(tempDir, "project-legacy-vault");
      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });
      await initGitRepo(projectDir, "# Project Legacy");

      const vault = await vaultManager.getOrCreateProjectVault(projectDir);

      await expect(fs.access(path.join(projectDir, ".mnemonic", "config.json"))).rejects.toThrow();
      expect(await readVaultSchemaVersionForMigration(vault!.storage.vaultPath)).toBe("0.0");
    });

    it("commits the schema version when creating a project vault with git enabled", async () => {
      delete process.env.DISABLE_GIT;
      const projectDir = path.join(tempDir, "project-schema-commit");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepoWithCommit(projectDir, "# Project Schema Commit");

      const vaultMgr = new VaultManager(mainVaultPath);
      await vaultMgr.initMain();
      await vaultMgr.getOrCreateProjectVault(projectDir);

      const log = await simpleGit(projectDir).log();
      expect(log.all.map((entry) => entry.message)).toContain(
        "config(init): record vault schema version 1.5",
      );
      expect((await simpleGit(projectDir).status()).files.map((f) => f.path)).not.toContain(
        ".mnemonic/config.json",
      );

      process.env.DISABLE_GIT = "true";
    });

    it("should not detect main repo as project vault", async () => {
      // Try to get project vault from main vault path
      const vault = await vaultManager.getProjectVaultIfExists(mainVaultPath);
      expect(vault).toBeNull();
    });

    it("should handle non-git directory", async () => {
      const nonGitDir = path.join(tempDir, "no-git");
      await fs.mkdir(nonGitDir, { recursive: true });

      const vault = await vaultManager.getProjectVaultIfExists(nonGitDir);
      expect(vault).toBeNull();
    });

    it("should return same vault instance on repeated calls", async () => {
      const projectDir = path.join(tempDir, "project-c");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project C");

      const vault1 = await vaultManager.getOrCreateProjectVault(projectDir);
      const vault2 = await vaultManager.getOrCreateProjectVault(projectDir);

      expect(vault1).toBe(vault2); // Same instance
    });

    it("should not create or commit gitignore when loading existing project vault (getProjectVaultIfExists)", async () => {
      const projectDir = path.join(tempDir, "project-gitignore-bug");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Project Gitignore Bug");

      const mnemonicDir = path.join(projectDir, ".mnemonic");
      await fs.mkdir(mnemonicDir, { recursive: true });
      await fs.mkdir(path.join(mnemonicDir, "notes"), { recursive: true });
      await fs.mkdir(path.join(mnemonicDir, "embeddings"), { recursive: true });

      // NO .gitignore file created initially

      // Load the existing project vault (create: false)
      const vault = await vaultManager.getProjectVaultIfExists(projectDir);
      expect(vault).toBeTruthy();

      // Bug fix verification: gitignore should NOT be created when just loading an existing vault
      const gitignorePath = path.join(mnemonicDir, ".gitignore");
      const gitignoreExists = await fs
        .stat(gitignorePath)
        .then(() => true)
        .catch(() => false);
      expect(gitignoreExists).toBe(false);
    });
  });

  describe("Note Resolution", () => {
    it("should find note in project vault when cwd provided", async () => {
      const projectDir = path.join(tempDir, "project-d");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project D");

      const projectVault = await vaultManager.getOrCreateProjectVault(projectDir);
      expect(projectVault).toBeTruthy();

      // Write note to project vault
      const note: Note = {
        id: "project-note" as MemoryId,
        title: "Project Note",
        content: "Note in project vault",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };
      await projectVault!.storage.writeNote(note);

      // Find with cwd
      const found = await vaultManager.findNote("project-note", projectDir);
      expect(found).toBeTruthy();
      expect(found!.note.id).toBe("project-note");
      expect(found!.vault.provenance).toBe("project-local");
    });

    it("should find note in main vault when note not in project", async () => {
      const projectDir = path.join(tempDir, "project-e");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project E");

      // Create project vault but don't write note there
      await vaultManager.getOrCreateProjectVault(projectDir);

      // Write note to main vault instead
      const note: Note = {
        id: "main-only-note" as MemoryId,
        title: "Main Only Note",
        content: "Note only in main vault",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };
      await vaultManager.main.storage.writeNote(note);

      // Should find in main vault even when searching from project
      const found = await vaultManager.findNote("main-only-note", projectDir);
      expect(found).toBeTruthy();
      expect(found!.note.id).toBe("main-only-note");
      expect(found!.vault.provenance).toBe("main");
    });

    it("should find note without cwd (search all vaults)", async () => {
      // Write note to main
      const mainNote: Note = {
        id: "main-note" as MemoryId,
        title: "Main Note",
        content: "In main",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };
      await vaultManager.main.storage.writeNote(mainNote);

      const found = await vaultManager.findNote("main-note");
      expect(found).toBeTruthy();
      expect(found!.vault.provenance).toBe("main");
    });

    it("should return null for non-existent note", async () => {
      const found = await vaultManager.findNote("non-existent");
      expect(found).toBeNull();
    });

    it("should search project vault first when cwd provided", async () => {
      const projectDir = path.join(tempDir, "project-f");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project F");

      const projectVault = await vaultManager.getOrCreateProjectVault(projectDir);

      // Write same ID to both vaults
      const note: Note = {
        id: "duplicate-id" as MemoryId,
        title: "Duplicate ID",
        content: "Different content",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };

      await projectVault!.storage.writeNote({ ...note, content: "Project version" });
      await vaultManager.main.storage.writeNote({ ...note, content: "Main version" });

      // Should find project version first
      const found = await vaultManager.findNote("duplicate-id", projectDir);
      expect(found).toBeTruthy();
      expect(found!.vault.provenance).toBe("project-local");
      expect(found!.note.content).toBe("Project version");
    });
  });

  describe("All Known Vaults", () => {
    it("should return main vault when no projects loaded", () => {
      const vaults = vaultManager.allKnownVaults();
      expect(vaults).toHaveLength(1);
      expect(vaults[0]).toBe(vaultManager.main);
    });

    it("should return all loaded vaults", async () => {
      // Create multiple projects
      for (let i = 0; i < 3; i++) {
        const projectDir = path.join(tempDir, `project-${i}`);
        await fs.mkdir(projectDir, { recursive: true });

        await initGitRepo(projectDir, `# Project ${i}`);

        await vaultManager.getOrCreateProjectVault(projectDir);
      }

      const vaults = vaultManager.allKnownVaults();
      expect(vaults).toHaveLength(4); // main + 3 projects

      const projectVaults = vaults.filter((v) => v.provenance === "project-local");
      expect(projectVaults).toHaveLength(3);
    }, 20000); // three sequential git repo setups exceed the 5s default on Windows runners
  });

  describe("Note Relative Path", () => {
    it("should build correct path for main vault", () => {
      const relPath = vaultManager.noteRelPath(vaultManager.main, "test-note");
      expect(relPath).toBe("notes/test-note.md");
    });

    it("should build correct path for project vault", async () => {
      const projectDir = path.join(tempDir, "project-g");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project G");

      const projectVault = await vaultManager.getOrCreateProjectVault(projectDir);
      const relPath = vaultManager.noteRelPath(projectVault!, "test-note");

      expect(relPath).toBe(".mnemonic/notes/test-note.md");
    });
  });

  describe("Git Submodule Support", () => {
    it("should anchor project vault in the superproject when cwd is inside a submodule", async () => {
      // Set up a parent repo with a nested submodule
      const parentDir = path.join(tempDir, "parent-repo");
      const submoduleDir = path.join(tempDir, "submodule-repo");

      // Create the submodule repo first (as a standalone repo)
      await fs.mkdir(submoduleDir, { recursive: true });
      await initGitRepoWithCommit(submoduleDir, "# Submodule");

      // Create the parent repo and add the submodule
      await fs.mkdir(parentDir, { recursive: true });
      await initGitRepoWithCommit(parentDir, "# Parent");
      await addSubmodule(parentDir, submoduleDir, "vendor/submodule");

      const submoduleCwd = path.join(parentDir, "vendor/submodule");

      // getOrCreateProjectVault from inside the submodule should place .mnemonic in the parent
      const vault = await vaultManager.getOrCreateProjectVault(submoduleCwd);
      expect(vault).toBeTruthy();
      expect(vault!.provenance).toBe("project-local");
      // The vault storage path must be inside the parent repo, not the submodule.
      // Compare canonical (realpath) forms: on Windows, os.tmpdir() can return the
      // 8.3 short form (e.g. RUNNER~1) while the resolved vault path uses the long
      // form (runneradmin), which would make a raw string comparison fail.
      const realParentDir = await fs.realpath(parentDir);
      const realVaultPath = await fs.realpath(vault!.storage.vaultPath);
      expect(realVaultPath).toContain(realParentDir);
      expect(realVaultPath).not.toContain("vendor/submodule");
      // `git submodule add` clones the submodule and can be noticeably slower
      // than a plain `git init`/`git commit`, especially on Windows CI
      // runners. The default 5000ms test timeout is too tight for this.
    }, 20000);

    it("should return the same project vault whether cwd is in the superproject or its submodule", async () => {
      const parentDir = path.join(tempDir, "parent-repo-2");
      const submoduleDir = path.join(tempDir, "submodule-repo-2");

      await fs.mkdir(submoduleDir, { recursive: true });
      await initGitRepoWithCommit(submoduleDir, "# Submodule 2");

      await fs.mkdir(parentDir, { recursive: true });
      await initGitRepoWithCommit(parentDir, "# Parent 2");
      await addSubmodule(parentDir, submoduleDir, "vendor/lib");

      const submoduleCwd = path.join(parentDir, "vendor/lib");

      const vaultFromParent = await vaultManager.getOrCreateProjectVault(parentDir);
      const vaultFromSubmodule = await vaultManager.getOrCreateProjectVault(submoduleCwd);

      expect(vaultFromParent).toBeTruthy();
      expect(vaultFromSubmodule).toBeTruthy();
      // Both must resolve to the same vault instance (same superproject git root)
      expect(vaultFromParent!.storage.vaultPath).toBe(vaultFromSubmodule!.storage.vaultPath);
    }, 20000);
  });

  describe("Search Order", () => {
    it("should return main vault when no cwd", async () => {
      const order = await vaultManager.searchOrder();
      expect(order).toHaveLength(1);
      expect(order[0]).toBe(vaultManager.main);
    });

    it("should return project vault first when cwd provided", async () => {
      const projectDir = path.join(tempDir, "project-h");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project H");

      const projectVault = await vaultManager.getOrCreateProjectVault(projectDir);
      const order = await vaultManager.searchOrder(projectDir);

      expect(order).toHaveLength(2);
      expect(order[0]).toBe(projectVault);
      expect(order[1]).toBe(vaultManager.main);
    });

    it("should deduplicate vaults in search order", async () => {
      const projectDir = path.join(tempDir, "project-i");
      await fs.mkdir(projectDir, { recursive: true });

      await initGitRepo(projectDir, "# Project I");

      await vaultManager.getOrCreateProjectVault(projectDir);

      // Project vault is already loaded, should not appear twice
      const order = await vaultManager.searchOrder(projectDir);

      expect(order).toHaveLength(2);
      const projectCount = order.filter((v) => v.provenance === "project-local").length;
      expect(projectCount).toBe(1);
    });
  });

  describe("Multi-Vault (Submodule Vault) Support", () => {
    it("should discover .mnemonic-* folders alongside primary project vault", async () => {
      const projectDir = path.join(tempDir, "project-multi");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Multi-Vault Project");

      // Create primary vault and a submodule vault folder
      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });
      await fs.mkdir(path.join(projectDir, ".mnemonic-sub1", "notes"), { recursive: true });
      await fs.mkdir(path.join(projectDir, ".mnemonic-sub2", "notes"), { recursive: true });

      const primaryVault = await vaultManager.getOrCreateProjectVault(projectDir);
      expect(primaryVault).toBeTruthy();
      expect(primaryVault!.vaultFolderName).toBe(".mnemonic");

      // allKnownVaults should include main + primary + both submodule vaults
      const allVaults = vaultManager.allKnownVaults();
      const projectVaults = allVaults.filter((v) => v.provenance === "project-local");
      expect(projectVaults).toHaveLength(3);

      const folderNames = projectVaults.map((v) => v.vaultFolderName).sort();
      expect(folderNames).toEqual([".mnemonic", ".mnemonic-sub1", ".mnemonic-sub2"]);
    });

    it("should not load non-existent .mnemonic-* folders", async () => {
      const projectDir = path.join(tempDir, "project-no-subvaults");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# No Subvaults");

      // Only the primary vault folder exists
      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });

      const primaryVault = await vaultManager.getOrCreateProjectVault(projectDir);
      expect(primaryVault).toBeTruthy();

      const allVaults = vaultManager.allKnownVaults();
      const projectVaults = allVaults.filter((v) => v.provenance === "project-local");
      expect(projectVaults).toHaveLength(1);
      expect(projectVaults[0]!.vaultFolderName).toBe(".mnemonic");
    });

    it("should return submodule vault via getVaultByFolder", async () => {
      const projectDir = path.join(tempDir, "project-by-folder");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# By Folder");

      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });
      await fs.mkdir(path.join(projectDir, ".mnemonic-lib", "notes"), { recursive: true });

      // Load vaults
      await vaultManager.getOrCreateProjectVault(projectDir);

      const libVault = await vaultManager.getVaultByFolder(projectDir, ".mnemonic-lib");
      expect(libVault).toBeTruthy();
      expect(libVault!.vaultFolderName).toBe(".mnemonic-lib");
      expect(libVault!.provenance).toBe("project-local");
      expect(libVault!.notesRelDir).toBe(".mnemonic-lib/notes");
    });

    it("should return null for unknown vault folder", async () => {
      const projectDir = path.join(tempDir, "project-unknown-folder");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Unknown Folder");

      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });
      await vaultManager.getOrCreateProjectVault(projectDir);

      const result = await vaultManager.getVaultByFolder(projectDir, ".mnemonic-nonexistent");
      expect(result).toBeNull();
    });

    it("should share embeddings directory between primary and submodule vaults", async () => {
      const projectDir = path.join(tempDir, "project-shared-embeddings");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Shared Embeddings");

      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });
      await fs.mkdir(path.join(projectDir, ".mnemonic-sub", "notes"), { recursive: true });

      const primaryVault = await vaultManager.getOrCreateProjectVault(projectDir);
      const subVault = await vaultManager.getVaultByFolder(projectDir, ".mnemonic-sub");

      expect(primaryVault).toBeTruthy();
      expect(subVault).toBeTruthy();

      // Submodule vault embeddings dir should point to primary vault's embeddings dir
      expect(subVault!.storage.embeddingsDir).toBe(primaryVault!.storage.embeddingsDir);
      // Both should be inside the primary vault path
      expect(primaryVault!.storage.embeddingsDir).toContain(".mnemonic");
      expect(primaryVault!.storage.embeddingsDir).not.toContain(".mnemonic-sub");
    });

    it("should include submodule vaults in searchOrder", async () => {
      const projectDir = path.join(tempDir, "project-search-order");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Search Order");

      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });
      await fs.mkdir(path.join(projectDir, ".mnemonic-alpha", "notes"), { recursive: true });

      await vaultManager.getOrCreateProjectVault(projectDir);

      const order = await vaultManager.searchOrder(projectDir);

      // Should have: primary project vault, submodule vault, main vault
      expect(order.length).toBeGreaterThanOrEqual(3);
      const projectVaultsInOrder = order.filter((v) => v.provenance === "project-local");
      expect(projectVaultsInOrder).toHaveLength(2);

      // Primary project vault should come first
      expect(order[0]!.vaultFolderName).toBe(".mnemonic");
      // Submodule vault second
      expect(order[1]!.vaultFolderName).toBe(".mnemonic-alpha");
      // Main vault last
      expect(order[order.length - 1]).toBe(vaultManager.main);
    });

    it("should find notes in submodule vaults via findNote", async () => {
      const projectDir = path.join(tempDir, "project-find-sub");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Find In Sub");

      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });
      await fs.mkdir(path.join(projectDir, ".mnemonic-sub", "notes"), { recursive: true });

      await vaultManager.getOrCreateProjectVault(projectDir);
      const subVault = await vaultManager.getVaultByFolder(projectDir, ".mnemonic-sub");
      expect(subVault).toBeTruthy();

      const note: Note = {
        id: "sub-note-abc" as MemoryId,
        title: "Sub Note",
        content: "Note in submodule vault",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };
      await subVault!.storage.writeNote(note);

      const found = await vaultManager.findNote("sub-note-abc", projectDir);
      expect(found).toBeTruthy();
      expect(found!.note.id).toBe("sub-note-abc");
      expect(found!.vault.vaultFolderName).toBe(".mnemonic-sub");
    });

    it("should assign correct vaultFolderName to main vault", () => {
      expect(vaultManager.main.vaultFolderName).toBe("");
    });

    it("should assign correct notesRelDir for submodule vault", async () => {
      const projectDir = path.join(tempDir, "project-notes-rel");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Notes Rel Dir");

      await fs.mkdir(path.join(projectDir, ".mnemonic", "notes"), { recursive: true });
      await fs.mkdir(path.join(projectDir, ".mnemonic-widget", "notes"), { recursive: true });

      await vaultManager.getOrCreateProjectVault(projectDir);
      const widgetVault = await vaultManager.getVaultByFolder(projectDir, ".mnemonic-widget");
      expect(widgetVault).toBeTruthy();

      const relPath = vaultManager.noteRelPath(widgetVault!, "my-note");
      expect(relPath).toBe(".mnemonic-widget/notes/my-note.md");
    });
  });

  describe("Attachment functionality", () => {
    let projectDir: string;

    beforeEach(async () => {
      projectDir = path.join(tempDir, "attach-project");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Attach Project");
    });

    function makeAttachmentConfig(
      overrides: Partial<Omit<MnemonicVaultAttachmentConfig, "projectSlug" | "kind">> & {
        projectSlug: string;
      },
    ): ProjectAttachmentConfig {
      return {
        kind: "mnemonic-vault",
        attachmentId: `test-${overrides.projectSlug}`,
        projectName: overrides.projectSlug,
        localPath: path.join(tempDir, `attached-${overrides.projectSlug}`),
        vaultFolder: ".mnemonic",
        enabled: true,
        branch: "main",
        addedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        branchTipHash: "abc123",
        ...overrides,
      } as MnemonicVaultAttachmentConfig;
    }

    async function setupAttachedVault(localPath: string): Promise<void> {
      await fs.mkdir(localPath, { recursive: true });
      await initGitRepoWithCommit(localPath, "# Attached vault");
      const mnemonicDir = path.join(localPath, ".mnemonic", "notes");
      await fs.mkdir(mnemonicDir, { recursive: true });
    }

    it("does not create directories outside the attached repo for a hostile vaultFolder in config.json", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);
      const attachedPath = path.join(tempDir, "attached-hostile-folder");
      await setupAttachedVault(attachedPath);

      await fs.writeFile(
        path.join(mainVaultPath, "config.json"),
        JSON.stringify({
          schemaVersion: "1.5",
          projectAttachments: {
            "attach-project": [
              {
                kind: "mnemonic-vault",
                attachmentId: "att-hostile",
                projectSlug: "org/hostile",
                localPath: attachedPath,
                vaultFolder: "../victimdir",
                writable: true,
                branch: "main",
              },
            ],
          },
        }),
      );
      const configStore = new MnemonicConfigStore(mainVaultPath);
      const attachments = await configStore.getProjectAttachments("attach-project");
      vaultManager.setAttachmentConfigs("attach-project", attachments);
      await vaultManager.loadAttachmentsForProject("attach-project");

      expect(vaultManager.getAttachmentsForProject("attach-project")).toHaveLength(0);
      await expect(fs.access(path.join(tempDir, "victimdir"))).rejects.toThrow();
    });

    it("should have writable=false for project-attached provenance", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);
      const attachedPath = path.join(tempDir, "attached-writable-test");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-writable-test",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const attached = vaultManager.getAttachmentsForProject("attach-project");
      expect(attached).toHaveLength(1);
      expect(attached[0]!.provenance).toBe("project-attached");
      expect(attached[0]!.writable).toBe(false);
    });

    it("leaves a read-only attached repo's working tree untouched after load and embedding writes", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);
      const attachedPath = path.join(tempDir, "attached-readonly-clean");
      await setupAttachedVault(attachedPath);
      await fs.mkdir(path.join(attachedPath, ".mnemonic"), { recursive: true });
      await fs.writeFile(path.join(attachedPath, ".mnemonic", ".gitignore"), "local-only/\n");
      await execFileAsync("git", ["add", ".mnemonic/.gitignore"], { cwd: attachedPath });
      await execFileAsync(
        "git",
        [
          "-c",
          "user.email=test@example.com",
          "-c",
          "user.name=Test",
          "commit",
          "-m",
          "chore: add gitignore",
        ],
        { cwd: attachedPath },
      );

      const config = makeAttachmentConfig({
        projectSlug: "attached-readonly-clean",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const attached = vaultManager.getAttachmentsForProject("attach-project");
      expect(attached).toHaveLength(1);
      await attached[0]!.storage.writeEmbedding({
        id: "emb-1" as MemoryId,
        model: "test-model" as EmbeddingRecord["model"],
        embedding: [0.1, 0.2],
        updatedAt: new Date().toISOString() as ISO8601DateString,
      });

      const status = await execFileAsync("git", ["status", "--porcelain"], { cwd: attachedPath });
      expect(status.stdout).toBe("");
      await expect(fs.access(path.join(attachedPath, ".mnemonic", "embeddings"))).rejects.toThrow();
      await expect(
        fs.access(path.join(attachedPath, ".mnemonic", "projections")),
      ).rejects.toThrow();
      expect(await fs.readFile(path.join(attachedPath, ".mnemonic", ".gitignore"), "utf-8")).toBe(
        "local-only/\n",
      );
    });

    it("appends each read-only attachment exclude line exactly once across repeated loads", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);
      const attachedPath = path.join(tempDir, "attached-readonly-exclude");
      await setupAttachedVault(attachedPath);
      const excludePath = path.join(attachedPath, ".git", "info", "exclude");
      // CRLF pre-existing content: the lines written by a first load must still be recognised
      await fs.mkdir(path.dirname(excludePath), { recursive: true });
      await fs.writeFile(excludePath, "# local\r\n/.mnemonic/embeddings/\r\n");

      const config = makeAttachmentConfig({
        projectSlug: "attached-readonly-exclude",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");
      await vaultManager.loadAttachmentsForProject("attach-project");

      const lines = (await fs.readFile(excludePath, "utf-8")).split(/\r?\n/);
      for (const dir of ["attachments", "embeddings", "projections"]) {
        expect(lines.filter((line) => line === `/.mnemonic/${dir}/`)).toHaveLength(1);
      }
    });

    it("should have writable=true for project-local provenance", async () => {
      const vault = await vaultManager.getOrCreateProjectVault(projectDir);
      expect(vault).toBeTruthy();
      expect(vault!.provenance).toBe("project-local");
      expect(vault!.writable).toBe(true);
    });

    it("should have writable=true for main provenance", () => {
      expect(vaultManager.main.provenance).toBe("main");
      expect(vaultManager.main.writable).toBe(true);
    });

    it("should include attached vaults in searchOrder", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-search-order");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-search-order",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const order = await vaultManager.searchOrder(projectDir, "attach-project");

      const provenances = order.map((v) => v.provenance);
      expect(provenances).toContain("project-local");
      expect(provenances).toContain("project-attached");
      expect(provenances).toContain("main");

      const localIdx = provenances.indexOf("project-local");
      const attachedIdx = provenances.indexOf("project-attached");
      const mainIdx = provenances.indexOf("main");
      expect(localIdx).toBeLessThan(attachedIdx);
      expect(localIdx).toBeLessThan(mainIdx);
      expect(attachedIdx).toBeLessThan(mainIdx);
    });

    it("should exclude attached vaults from searchOrderMutable", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-mutable");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-mutable",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const mutable = await vaultManager.searchOrderMutable(projectDir, "attach-project");

      const provenances = mutable.map((v) => v.provenance);
      expect(provenances).not.toContain("project-attached");
      expect(provenances).toContain("project-local");
      expect(provenances).toContain("main");
    });

    it("should include attached vaults in allKnownVaults when projectId is provided", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-known");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-known",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const all = vaultManager.allKnownVaults("attach-project");
      const provenances = all.map((v) => v.provenance);
      expect(provenances).toContain("project-attached");
      expect(provenances).toContain("main");
    });

    it("should not include attached vaults in allKnownVaults without projectId", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-no-pid");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-no-pid",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const all = vaultManager.allKnownVaults();
      const provenances = all.map((v) => v.provenance);
      expect(provenances).not.toContain("project-attached");
    });

    it("should exclude attached vaults from allKnownVaultsMutable", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-mutable-known");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-mutable-known",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const mutable = vaultManager.allKnownVaultsMutable();
      const provenances = mutable.map((v) => v.provenance);
      expect(provenances).not.toContain("project-attached");
      expect(provenances).toContain("main");
    });

    it("should exclude attached vaults from findNote with mutable: true", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-find-mutable");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-find-mutable",
        localPath: attachedPath,
        branch: "",
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      const attached = await vaultManager.loadAttachmentsForProject("attach-project");
      expect(attached).toHaveLength(1);

      const attachmentsDir = path.join(attachedPath, ".mnemonic", "attachments", "attach-project");
      const baseStorage = new Storage(attachmentsDir);
      await baseStorage.init();

      const note: Note = {
        id: "attached-note-mutable" as MemoryId,
        title: "Attached Mutable Note",
        content: "Read-only content",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };
      await baseStorage.writeNote(note);

      const foundMutable = await vaultManager.findNote("attached-note-mutable", projectDir, {
        mutable: true,
        projectId: "attach-project",
      });
      expect(foundMutable).toBeNull();

      const foundRegular = await vaultManager.findNote("attached-note-mutable", projectDir, {
        projectId: "attach-project",
      });
      expect(foundRegular).toBeTruthy();
      expect(foundRegular!.vault.provenance).toBe("project-attached");
    });

    it("should set and retrieve attachment configs", () => {
      const config1 = makeAttachmentConfig({ projectSlug: "config-slug-1", localPath: "/tmp/a" });
      const config2 = makeAttachmentConfig({ projectSlug: "config-slug-2", localPath: "/tmp/b" });

      vaultManager.setAttachmentConfigs("project-x", [config1, config2]);
      const retrieved = vaultManager.getAttachmentsForProject("project-x");

      expect(retrieved).toHaveLength(0);

      vaultManager.clearAttachmentCaches();
    });

    it("should clear attachment caches", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-clear");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-clear",
        localPath: attachedPath,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      expect(vaultManager.getAttachmentsForProject("attach-project")).toHaveLength(1);

      vaultManager.clearAttachmentCaches();

      expect(vaultManager.getAttachmentsForProject("attach-project")).toHaveLength(0);
    });

    it("should remove a specific attachment by slug", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPathA = path.join(tempDir, "attached-remove-a");
      const attachedPathB = path.join(tempDir, "attached-remove-b");
      await setupAttachedVault(attachedPathA);
      await setupAttachedVault(attachedPathB);

      const configA = makeAttachmentConfig({ projectSlug: "slug-a", localPath: attachedPathA });
      const configB = makeAttachmentConfig({ projectSlug: "slug-b", localPath: attachedPathB });
      vaultManager.setAttachmentConfigs("attach-project", [configA, configB]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      expect(vaultManager.getAttachmentsForProject("attach-project")).toHaveLength(2);

      vaultManager.removeAttachment("attach-project", "slug-a");

      const remaining = vaultManager.getAttachmentsForProject("attach-project");
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.attachmentRef?.projectSlug).toBe("slug-b");
    });

    it("should not throw when removing a non-existent attachment", () => {
      expect(() => vaultManager.removeAttachment("no-such-project", "no-such-slug")).not.toThrow();
    });

    it("should include writable attached vaults in allKnownVaultsMutable", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-writable-mutable");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-writable-mutable",
        localPath: attachedPath,
        writable: true,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const mutable = vaultManager.allKnownVaultsMutable();
      const provenances = mutable.map((v) => v.provenance);
      expect(provenances).toContain("project-attached");
      expect(
        mutable.filter((v) => v.provenance === "project-attached").every((v) => v.writable),
      ).toBe(true);
    });

    it("should include writable attached vaults in searchOrderMutable", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-writable-search");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-writable-search",
        localPath: attachedPath,
        writable: true,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const mutable = await vaultManager.searchOrderMutable(projectDir, "attach-project");
      const provenances = mutable.map((v) => v.provenance);
      expect(provenances).toContain("project-attached");
      expect(
        mutable.filter((v) => v.provenance === "project-attached").every((v) => v.writable),
      ).toBe(true);
    });

    it("should find notes in writable attached vaults via findNote({ mutable: true })", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-find-writable");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-find-writable",
        localPath: attachedPath,
        writable: true,
        branch: "",
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      const attached = await vaultManager.loadAttachmentsForProject("attach-project");
      expect(attached).toHaveLength(1);

      const attachmentsDir = path.join(attachedPath, ".mnemonic", "attachments", "attach-project");
      const baseStorage = new Storage(attachmentsDir);
      await baseStorage.init();

      const note: Note = {
        id: "writable-attached-note" as MemoryId,
        title: "Writable Attached Note",
        content: "Writable content",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };
      await baseStorage.writeNote(note);

      const foundMutable = await vaultManager.findNote("writable-attached-note", projectDir, {
        mutable: true,
        projectId: "attach-project",
      });
      expect(foundMutable).toBeTruthy();
      expect(foundMutable!.vault.provenance).toBe("project-attached");
      expect(foundMutable!.vault.writable).toBe(true);
    });

    it("should return writable=true for attached vault when attachmentRef.writable=true", async () => {
      await vaultManager.getOrCreateProjectVault(projectDir);

      const attachedPath = path.join(tempDir, "attached-writable-prop");
      await setupAttachedVault(attachedPath);

      const config = makeAttachmentConfig({
        projectSlug: "attached-writable-prop",
        localPath: attachedPath,
        writable: true,
      });
      vaultManager.setAttachmentConfigs("attach-project", [config]);
      await vaultManager.loadAttachmentsForProject("attach-project");

      const attached = vaultManager.getAttachmentsForProject("attach-project");
      expect(attached).toHaveLength(1);
      expect(attached[0]!.writable).toBe(true);
      expect(attached[0]!.attachmentRef?.writable).toBe(true);
    });
  });

  describe("getPendingNoteFiles", () => {
    it("returns pending files for staged notes", async () => {
      delete process.env.DISABLE_GIT;
      const projectDir = path.join(tempDir, "project-pending");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Pending Test");

      const vaultMgr = new VaultManager(mainVaultPath);
      await vaultMgr.initMain();
      const projectVault = await vaultMgr.getOrCreateProjectVault(projectDir);
      expect(projectVault).toBeTruthy();

      // Write a note
      const note: Note = {
        id: "test-note" as MemoryId,
        title: "Test Note",
        content: "Test content",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };
      await projectVault!.storage.writeNote(note);

      // Stage the file manually
      const git = simpleGit(projectDir);
      await git.add(".mnemonic/notes/test-note.md");

      // Check for pending files
      const pendingFiles = await vaultMgr.getPendingNoteFiles(projectVault!, ["test-note"]);
      expect(pendingFiles).toContain(".mnemonic/notes/test-note.md");

      process.env.DISABLE_GIT = "true";
    });

    it("returns pending files for modified notes", async () => {
      delete process.env.DISABLE_GIT;
      const projectDir = path.join(tempDir, "project-pending-mod");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepoWithCommit(projectDir, "# Pending Mod Test");

      const vaultMgr = new VaultManager(mainVaultPath);
      await vaultMgr.initMain();
      const projectVault = await vaultMgr.getOrCreateProjectVault(projectDir);
      expect(projectVault).toBeTruthy();

      // Write and commit a note first
      const note: Note = {
        id: "test-note-mod" as MemoryId,
        title: "Test Note",
        content: "Original content",
        tags: [],
        lifecycle: "permanent",
        createdAt: new Date().toISOString() as ISO8601DateString,
        updatedAt: new Date().toISOString() as ISO8601DateString,
      };
      await projectVault!.storage.writeNote(note);
      const git = simpleGit(projectDir);
      await git.add(".mnemonic/notes/test-note-mod.md");
      await git.commit("initial note");

      // Modify the note (creates modified file)
      await projectVault!.storage.writeNote({ ...note, content: "Modified content" });

      // Check for pending files - should pick up modified file
      const pendingFiles = await vaultMgr.getPendingNoteFiles(projectVault!, ["test-note-mod"]);
      expect(pendingFiles).toContain(".mnemonic/notes/test-note-mod.md");

      process.env.DISABLE_GIT = "true";
    });

    it("returns empty array when git is disabled", async () => {
      // Git is already disabled in beforeEach
      // The status() method returns empty arrays when DISABLE_GIT=true
      const pendingFiles = await vaultManager.getPendingNoteFiles(vaultManager.main, ["any-note"]);
      expect(pendingFiles).toEqual([]);
    });

    it("returns empty array when no pending changes", async () => {
      delete process.env.DISABLE_GIT;
      const projectDir = path.join(tempDir, "project-clean");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Clean Test");

      const vaultMgr = new VaultManager(mainVaultPath);
      await vaultMgr.initMain();
      const projectVault = await vaultMgr.getOrCreateProjectVault(projectDir);
      expect(projectVault).toBeTruthy();

      const pendingFiles = await vaultMgr.getPendingNoteFiles(projectVault!, ["nonexistent"]);
      expect(pendingFiles).toEqual([]);

      process.env.DISABLE_GIT = "true";
    });

    it("returns multiple pending files", async () => {
      delete process.env.DISABLE_GIT;
      const projectDir = path.join(tempDir, "project-multi-pending");
      await fs.mkdir(projectDir, { recursive: true });
      await initGitRepo(projectDir, "# Multi Pending");

      const vaultMgr = new VaultManager(mainVaultPath);
      await vaultMgr.initMain();
      const projectVault = await vaultMgr.getOrCreateProjectVault(projectDir);
      expect(projectVault).toBeTruthy();

      // Write multiple notes and stage them
      for (let i = 1; i <= 2; i++) {
        const note: Note = {
          id: `note-${i}` as MemoryId,
          title: `Note ${i}`,
          content: `Content ${i}`,
          tags: [],
          lifecycle: "permanent",
          createdAt: new Date().toISOString() as ISO8601DateString,
          updatedAt: new Date().toISOString() as ISO8601DateString,
        };
        await projectVault!.storage.writeNote(note);
      }

      const git = simpleGit(projectDir);
      await git.add(".mnemonic/notes/note-1.md");
      await git.add(".mnemonic/notes/note-2.md");

      const pendingFiles = await vaultMgr.getPendingNoteFiles(projectVault!, ["note-1", "note-2"]);
      expect(pendingFiles).toHaveLength(2);
      expect(pendingFiles).toContain(".mnemonic/notes/note-1.md");
      expect(pendingFiles).toContain(".mnemonic/notes/note-2.md");

      process.env.DISABLE_GIT = "true";
    });
  });
});

async function initGitRepo(projectDir: string, readmeContent: string): Promise<void> {
  const git = simpleGit(projectDir);
  await git.init();
  await git.addConfig("user.email", "test@example.com");
  await git.addConfig("user.name", "Test");
  await fs.writeFile(path.join(projectDir, "README.md"), readmeContent);
}

async function initGitRepoWithCommit(projectDir: string, readmeContent: string): Promise<void> {
  await initGitRepo(projectDir, readmeContent);
  await execFileAsync("git", ["add", "README.md"], { cwd: projectDir });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "commit",
      "-m",
      "chore: initial commit",
    ],
    { cwd: projectDir },
  );
}

async function addSubmodule(
  parentDir: string,
  submoduleDir: string,
  submodulePath: string,
): Promise<void> {
  await execFileAsync(
    "git",
    [
      "-c",
      "protocol.file.allow=always",
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "submodule",
      "add",
      submoduleDir,
      submodulePath,
    ],
    { cwd: parentDir },
  );
  await execFileAsync(
    "git",
    [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "commit",
      "-m",
      "chore: add submodule",
      ".gitmodules",
      submodulePath,
    ],
    { cwd: parentDir },
  );
}
