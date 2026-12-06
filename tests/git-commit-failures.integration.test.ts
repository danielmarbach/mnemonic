import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GitOps } from "../src/git.js";
import {
  callLocalMcpResponse,
  execFileAsync,
  extractRememberedId,
  initTestRepo,
  initTestVaultRepo,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";

async function installSilentRejectingHook(repoDir: string): Promise<void> {
  // Exits non-zero without writing anything, so git produces no stderr.
  await writeFile(path.join(repoDir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", {
    encoding: "utf-8",
    mode: 0o755,
  });
}

async function headCommitCount(repoDir: string): Promise<number> {
  const { stdout } = await execFileAsync("git", ["rev-list", "--count", "--all"], {
    cwd: repoDir,
  });
  return Number(stdout.trim());
}

describe("vault commit failures", () => {
  it("reports a silently rejected commit as failed instead of committed", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-silent-hook-"));
    tempDirs.push(vaultDir);
    await initTestVaultRepo(vaultDir);
    await installSilentRejectingHook(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const response = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Silent hook test",
          content: "The pre-commit hook rejects this commit without output.",
          tags: ["integration"],
          scope: "global",
        },
        { ollamaUrl: embeddingServer.url, disableGit: false },
      );

      extractRememberedId(response.text);
      const persistence = response.structuredContent?.["persistence"] as Record<string, unknown>;
      const git = persistence?.["git"] as Record<string, unknown>;
      expect(git?.["commit"]).toBe("failed");
      expect(git?.["commitOperation"]).toBe("commit");
      // The error text is platform-dependent: on Windows git also writes CRLF
      // warnings to stderr, so simple-git raises with those instead of the
      // empty-hash message (covered by the unit test). Either way it's a failure.
      expect(String(git?.["commitError"] ?? "")).not.toBe("");
      expect(persistence?.["durability"]).toBe("local-only");
      expect(response.text).toContain("Recovery: manual exact git recovery allowed");
      expect(await headCommitCount(vaultDir)).toBe(0);
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("GitOps returns failed for a silent hook rejection", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-silent-hook-gitops-"));
    tempDirs.push(repoDir);
    await initTestVaultRepo(repoDir);
    await installSilentRejectingHook(repoDir);
    await mkdir(path.join(repoDir, "notes"));
    await writeFile(path.join(repoDir, "notes", "a.md"), "a\n", "utf-8");

    const git = new GitOps(repoDir);
    await git.init();
    const result = await git.commitWithStatus("remember: a", ["notes/a.md"]);

    expect(result).toMatchObject({ status: "failed", operation: "commit" });
    expect(await headCommitCount(repoDir)).toBe(0);
  });

  it("GitOps skips when only files outside the scoped paths are staged", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-scoped-status-"));
    tempDirs.push(repoDir);
    await initTestVaultRepo(repoDir);
    await mkdir(path.join(repoDir, "notes"));
    await writeFile(path.join(repoDir, "notes", "a.md"), "a\n", "utf-8");
    await writeFile(path.join(repoDir, "README.md"), "initial\n", "utf-8");
    await execFileAsync("git", ["add", "."], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

    await writeFile(path.join(repoDir, "README.md"), "initial\nunrelated\n", "utf-8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });

    const git = new GitOps(repoDir);
    await git.init();
    const result = await git.commitWithStatus("remember: a", ["notes/a.md"]);

    expect(result).toEqual({ status: "skipped", reason: "no-changes" });
    expect(await headCommitCount(repoDir)).toBe(1);
    const { stdout } = await execFileAsync("git", ["diff", "--cached", "--name-only"], {
      cwd: repoDir,
    });
    expect(stdout.trim()).toBe("README.md");
  });

  it("reports a failed source-vault commit when move_memory leaves the deletion uncommitted", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-move-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-move-project-"));
    tempDirs.push(vaultDir, repoDir);
    await initTestVaultRepo(vaultDir);
    await initTestRepo(repoDir);
    const embeddingServer = await startFakeEmbeddingServer();
    const options = { ollamaUrl: embeddingServer.url, disableGit: false };

    try {
      const remembered = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Move source commit failure",
          content: "Lives in the project vault until it is moved to the main vault.",
          tags: ["integration"],
          scope: "project",
          cwd: repoDir,
          allowProtectedBranch: true,
        },
        options,
      );
      const noteId = extractRememberedId(remembered.text);
      await installSilentRejectingHook(repoDir);

      const moved = await callLocalMcpResponse(
        vaultDir,
        "move_memory",
        { id: noteId, target: "main-vault", cwd: repoDir, allowProtectedBranch: true },
        options,
      );

      expect(moved.structuredContent).toMatchObject({
        persistence: {
          git: { commit: "failed", push: "skipped", pushReason: "commit-failed" },
          durability: "local-only",
          retry: {
            attemptedCommit: {
              subject: "move: Move source commit failure",
              files: [`.mnemonic/notes/${noteId}.md`],
              gitRoot: expect.stringContaining("mnemonic-move-project-"),
            },
          },
        },
      });
      expect(moved.text).toContain("Recovery: manual exact git recovery allowed");
      const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "--name-only", "HEAD"], {
        cwd: repoDir,
      });
      expect(stdout).toContain(noteId);
    } finally {
      await embeddingServer.close();
    }
  }, 30000);
});
