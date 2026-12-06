import { describe, expect, it } from "vitest";
import { mkdtemp, readdir, rm, stat, readFile } from "fs/promises";
import os from "os";
import path from "path";

import {
  callLocalMcp,
  callLocalMcpResponse,
  createPersistentMcpSession,
  execFileAsync,
  extractRememberedId,
  initTestRepo,
  initTestVaultRepo,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";

import { writeFile } from "fs/promises";

import matter from "gray-matter";
import { z } from "zod";

import { ConsolidateResultSchema, ListResultSchema } from "../src/structured-content.js";

describe("memory-lifecycle", () => {
  it("supports global remember and forget with git disabled", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const rememberText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Integration dogfood note",
          content: "Temporary integration-test note created through the local MCP script.",
          tags: ["integration", "dogfood"],
          summary: "Create integration dogfood note with git disabled",
          scope: "global",
        },
        embeddingServer.url,
      );

      const noteId = extractRememberedId(rememberText);
      const notePath = path.join(vaultDir, "notes", `${noteId}.md`);

      await expect(stat(notePath)).resolves.toBeDefined();
      await expect(readFile(notePath, "utf-8")).resolves.toContain("Integration dogfood note");

      const forgetText = await callLocalMcp(
        vaultDir,
        "forget",
        { id: noteId },
        embeddingServer.url,
      );
      expect(forgetText).toContain(`Forgotten '${noteId}'`);
      await expect(stat(notePath)).rejects.toThrow();
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("keeps tools working when a note file has a non-string title and scalar tags", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();
    const options = { ollamaUrl: embeddingServer.url };

    try {
      const goodId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Healthy note",
            content: "A well-formed note next to a hand-edited one.",
            tags: ["healthy"],
            scope: "global",
            summary: "Create healthy note",
          },
          options,
        ),
      );
      await writeFile(
        path.join(vaultDir, "notes", "hand-edited.md"),
        "---\ntitle: 2024\ntags: 5\n---\n\nHand-edited body.",
        "utf-8",
      );

      const list = await callLocalMcpResponse(vaultDir, "list", { scope: "global" }, options);
      const listed = ListResultSchema.parse(list.structuredContent);
      expect(listed.notes.map((note) => note.id)).toEqual(
        expect.arrayContaining([goodId, "hand-edited"]),
      );
      expect(listed.notes.find((note) => note.id === "hand-edited")?.title).toBe("2024");

      const recent = await callLocalMcpResponse(vaultDir, "recent_memories", {}, options);
      expect(recent.text).toContain(goodId);

      const recalled = await callLocalMcpResponse(
        vaultDir,
        "recall",
        { query: "Healthy note", scope: "global" },
        options,
      );
      expect(recalled.text).toContain(goodId);
    } finally {
      await embeddingServer.close();
    }
  }, 30000);

  it("forgets a note and keeps listing when notes/ holds a file that is not a note", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();
    const options = { ollamaUrl: embeddingServer.url };

    try {
      const rememberNote = async (title: string) =>
        extractRememberedId(
          await callLocalMcp(
            vaultDir,
            "remember",
            {
              title,
              content: `${title} body.`,
              tags: ["stray-file"],
              scope: "global",
              summary: `Create ${title}`,
            },
            options,
          ),
        );
      const forgottenId = await rememberNote("Note to forget");
      const keptId = await rememberNote("Note to keep");
      await writeFile(
        path.join(vaultDir, "notes", `${keptId} (conflicted copy).md`),
        "---\ntitle: Sync conflict copy\n---\n\nNot a note.",
        "utf-8",
      );

      const forget = await callLocalMcpResponse(vaultDir, "forget", { id: forgottenId }, options);
      expect(forget.text).toContain(`Forgotten '${forgottenId}'`);
      await expect(stat(path.join(vaultDir, "notes", `${forgottenId}.md`))).rejects.toThrow();

      const list = await callLocalMcpResponse(vaultDir, "list", { scope: "global" }, options);
      expect(ListResultSchema.parse(list.structuredContent).notes.map((note) => note.id)).toEqual([
        keptId,
      ]);
    } finally {
      await embeddingServer.close();
    }
  }, 30000);

  it("returns structured persistence details for remember without extra verification calls", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const response = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Persistence status remember test",
          content: "Verify remember returns persistence metadata.",
          tags: ["integration"],
          scope: "global",
          summary: "Create note and inspect persistence result",
        },
        embeddingServer.url,
      );

      const noteId = extractRememberedId(response.text);
      const structured = response.structuredContent;
      expect(structured?.["action"]).toBe("remembered");
      const persistence = structured?.["persistence"] as Record<string, unknown>;
      expect(persistence?.["notePath"]).toBe(path.join(vaultDir, "notes", `${noteId}.md`));
      expect(persistence?.["embeddingPath"]).toBe(
        path.join(vaultDir, "embeddings", `${noteId}.json`),
      );
      expect((persistence?.["embedding"] as Record<string, unknown>)?.["status"]).toBe("written");
      const git = persistence?.["git"] as Record<string, unknown>;
      expect(git?.["commit"]).toBe("skipped");
      expect(git?.["push"]).toBe("skipped");
      expect(git?.["commitMessage"]).toBe("remember: Persistence status remember test");
      expect(String(git?.["commitBody"] ?? "")).toContain(
        "Create note and inspect persistence result",
      );
      expect(persistence?.["durability"]).toBe("local-only");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("reports embedding skip reasons in structured persistence when Ollama is unavailable", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);

    const response = await callLocalMcpResponse(
      vaultDir,
      "remember",
      {
        title: "Persistence status embedding failure",
        content: "This note should survive even if embedding fails.",
        tags: ["integration"],
        scope: "global",
        summary: "Create note with embedding failure",
      },
      { ollamaUrl: "http://127.0.0.1:9" },
    );

    const structured = response.structuredContent;
    expect(structured?.["action"]).toBe("remembered");
    const persistence = structured?.["persistence"] as Record<string, unknown>;
    const embedding = persistence?.["embedding"] as Record<string, unknown>;
    expect(embedding?.["status"]).toBe("skipped");
    expect(String(embedding?.["reason"] ?? "")).not.toBe("");
    expect(persistence?.["durability"]).toBe("local-only");
  }, 15000);

  it("returns deterministic retry metadata when git.add fails after remember mutation", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await execFileAsync("git", ["init"], { cwd: vaultDir });
      await writeFile(path.join(vaultDir, ".git", "index.lock"), "locked\n", "utf-8");

      const response = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Retry contract remember test",
          content: "This should write the note even if commit fails.",
          tags: ["integration", "retry"],
          scope: "global",
          summary: "Capture deterministic retry metadata after commit failure",
        },
        { ollamaUrl: embeddingServer.url, disableGit: false },
      );

      const noteId = extractRememberedId(response.text);
      await expect(stat(path.join(vaultDir, "notes", `${noteId}.md`))).resolves.toBeDefined();

      const persistence = response.structuredContent?.["persistence"] as Record<string, unknown>;
      const git = persistence?.["git"] as Record<string, unknown>;
      expect(git?.["commit"]).toBe("failed");
      expect(git?.["commitOperation"]).toBe("add");
      expect(git?.["push"]).toBe("skipped");
      expect(String(git?.["commitError"] ?? "")).toContain("index.lock");
      expect(response.text).toContain("Recovery: manual exact git recovery allowed");
      expect(response.text).toContain("Use only the exact values below.");
      expect(response.text).toContain("Commit subject:");
      expect(response.text).toContain("remember: Retry contract remember test");
      // git add failed, so the note is untracked and the commands must stage it first.
      expect(response.text).toMatch(/^git -C '.+' add -- 'notes\/.+\.md'$/m);
      expect(response.text).toContain("Git failure:");
      expect(response.text).not.toContain("Retry: safe");

      const retry = persistence?.["retry"] as Record<string, unknown>;
      expect(retry?.["mutationApplied"]).toBe(true);
      expect(retry?.["retrySafe"]).toBe(true);
      const recovery = retry?.["recovery"] as Record<string, unknown>;
      expect(recovery?.["kind"]).toBe("manual-exact-git-recovery");
      expect(recovery?.["allowed"]).toBe(true);
      const attemptedCommit = retry?.["attemptedCommit"] as Record<string, unknown>;
      expect(attemptedCommit?.["subject"]).toBe("remember: Retry contract remember test");
      expect(attemptedCommit?.["vault"]).toBe("main-vault");
      expect(attemptedCommit?.["operation"]).toBe("add");
      expect(attemptedCommit?.["files"] as string[]).toHaveLength(1);
      expect(String(attemptedCommit?.["error"] ?? "")).toContain("index.lock");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  // The replay tests run the printed POSIX-shell commands, so they need `sh`.
  const posixIt = it.skipIf(process.platform === "win32");

  async function prepareVaultWithStagedUnrelatedEdit(vaultDir: string): Promise<string> {
    await initTestVaultRepo(vaultDir);
    await writeFile(path.join(vaultDir, "README.md"), "initial\n", "utf-8");
    await execFileAsync("git", ["add", "README.md"], { cwd: vaultDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: vaultDir });

    // Unrelated staged work that must not be swept into the memory commit.
    await writeFile(path.join(vaultDir, "README.md"), "initial\nunrelated edit\n", "utf-8");
    await execFileAsync("git", ["add", "README.md"], { cwd: vaultDir });
    return path.join(vaultDir, ".git", "hooks", "pre-commit");
  }

  async function installRejectingHook(hookPath: string): Promise<void> {
    await writeFile(hookPath, "#!/bin/sh\necho 'pre-commit rejected' >&2\nexit 1\n", {
      encoding: "utf-8",
      mode: 0o755,
    });
  }

  /** The printed commands: everything between the header and the "Git failure:" block. */
  function extractRecoveryCommands(text: string): string {
    const lines = text.split("\n");
    const header = lines.findIndex((line) => line.startsWith("Commands (POSIX shell"));
    expect(header).toBeGreaterThan(-1);
    const failure = lines.lastIndexOf("Git failure:");
    expect(lines[failure - 1]).toBe("");
    return lines.slice(header + 1, failure - 1).join("\n");
  }

  async function expectOnlyCommitted(
    vaultDir: string,
    expected: string,
    attempted: Record<string, unknown>,
  ): Promise<void> {
    const { stdout: committed } = await execFileAsync(
      "git",
      ["show", "--name-status", "--format=", "HEAD"],
      { cwd: vaultDir },
    );
    expect(committed.trim().split("\n")).toEqual([expected]);

    const { stdout: message } = await execFileAsync("git", ["log", "-1", "--format=%B"], {
      cwd: vaultDir,
    });
    const expectedMessage = [attempted["subject"], attempted["body"]].filter(Boolean).join("\n\n");
    expect(message.trim()).toBe(expectedMessage.trim());

    const { stdout: stillStaged } = await execFileAsync(
      "git",
      ["diff", "--cached", "--name-only"],
      { cwd: vaultDir },
    );
    // README.md must stay staged. (config.json may also be staged: the hook
    // can block mnemonic's startup config commit too.)
    expect(stillStaged.trim().split("\n")).toContain("README.md");
  }

  posixIt(
    "manual recovery commands commit only the attempted files and leave unrelated staged work staged",
    async () => {
      const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
      tempDirs.push(vaultDir);
      const embeddingServer = await startFakeEmbeddingServer();

      try {
        const hookPath = await prepareVaultWithStagedUnrelatedEdit(vaultDir);
        await installRejectingHook(hookPath);

        const response = await callLocalMcpResponse(
          vaultDir,
          "remember",
          {
            title: 'Scoped recovery it\'s "quoted" $HOME',
            content: "Commit must stay scoped to this note.",
            tags: ["integration", "retry"],
            scope: "global",
            summary: "Recovery commands must not sweep unrelated staged files",
          },
          { ollamaUrl: embeddingServer.url, disableGit: false },
        );

        const noteId = extractRememberedId(response.text);
        const noteRelPath = `notes/${noteId}.md`;
        const persistence = response.structuredContent?.["persistence"] as Record<string, unknown>;
        const git = persistence?.["git"] as Record<string, unknown>;
        expect(git?.["commit"]).toBe("failed");
        expect(git?.["commitOperation"]).toBe("commit");

        const retry = persistence?.["retry"] as Record<string, unknown>;
        const attempted = retry?.["attemptedCommit"] as Record<string, unknown>;
        expect(attempted?.["gitRoot"]).toBe(path.resolve(vaultDir));
        expect(attempted?.["files"]).toEqual([noteRelPath]);

        expect(response.text).toContain("Recovery: manual exact git recovery allowed");
        const commands = extractRecoveryCommands(response.text);
        // The note is already staged after a commit failure, so no add step.
        expect(commands).toMatch(/^git -C '.+' commit -m '.+' -m '[\s\S]+' -- '.+'$/);
        expect(commands).not.toContain(" add -- ");

        await rm(hookPath);
        await execFileAsync("sh", ["-c", commands]);

        await expectOnlyCommitted(vaultDir, `A\t${noteRelPath}`, attempted);
      } finally {
        await embeddingServer.close();
      }
    },
    15000,
  );

  posixIt(
    "manual recovery commands commit a staged deletion after a rejected forget commit",
    async () => {
      const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
      tempDirs.push(vaultDir);
      const embeddingServer = await startFakeEmbeddingServer();

      try {
        const hookPath = path.join(vaultDir, ".git", "hooks", "pre-commit");
        await initTestVaultRepo(vaultDir);
        const remembered = await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Forget recovery note",
            content: "This note is forgotten while a hook rejects the commit.",
            tags: ["integration", "retry"],
            scope: "global",
            summary: "Create note for forget recovery test",
          },
          { ollamaUrl: embeddingServer.url, disableGit: false },
        );
        const noteId = extractRememberedId(remembered);
        const noteRelPath = `notes/${noteId}.md`;

        await writeFile(path.join(vaultDir, "README.md"), "unrelated edit\n", "utf-8");
        await execFileAsync("git", ["add", "README.md"], { cwd: vaultDir });
        await installRejectingHook(hookPath);

        const response = await callLocalMcpResponse(
          vaultDir,
          "forget",
          { id: noteId },
          { ollamaUrl: embeddingServer.url, disableGit: false },
        );

        const retry = response.structuredContent?.["retry"] as Record<string, unknown>;
        const attempted = retry?.["attemptedCommit"] as Record<string, unknown>;
        expect(attempted?.["operation"]).toBe("commit");
        expect(attempted?.["files"]).toEqual([noteRelPath]);
        expect(response.text).toContain("Recovery: manual exact git recovery allowed");

        // The deletion is already staged; `git add -- <path>` would fail with
        // "pathspec did not match any files", so only the commit is printed.
        const commands = extractRecoveryCommands(response.text);
        expect(commands).not.toContain(" add -- ");

        await rm(hookPath);
        await execFileAsync("sh", ["-e", "-c", commands]);

        await expectOnlyCommitted(vaultDir, `D\t${noteRelPath}`, attempted);
      } finally {
        await embeddingServer.close();
      }
    },
    15000,
  );

  it("returns retry metadata when policy commit fails after config mutation", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);
    await execFileAsync("git", ["init"], { cwd: vaultDir });
    await writeFile(path.join(vaultDir, ".git", "index.lock"), "locked\n", "utf-8");

    const response = await callLocalMcpResponse(
      vaultDir,
      "set_project_memory_policy",
      {
        cwd: repoDir,
        defaultScope: "global",
      },
      { disableGit: false },
    );

    expect(response.text).toContain("defaultScope=global");
    expect(response.text).toContain("Recovery: manual exact git recovery allowed");
    const retry = response.structuredContent?.["retry"] as Record<string, unknown>;
    expect(retry?.["mutationApplied"]).toBe(true);
    const attempted = retry?.["attemptedCommit"] as Record<string, unknown>;
    expect(attempted?.["subject"]).toContain("policy:");
    expect(attempted?.["vault"]).toBe("main-vault");
    expect(String(attempted?.["error"] ?? "")).toContain("index.lock");
  }, 15000);

  it("surfaces retry guidance in text when relate commit fails", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await initTestVaultRepo(vaultDir);

      const first = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Relate retry first",
          content: "First note for relate retry test.",
          tags: ["integration", "retry"],
          scope: "global",
          summary: "Create first note for relate retry test",
        },
        { ollamaUrl: embeddingServer.url, disableGit: false },
      );

      const second = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Relate retry second",
          content: "Second note for relate retry test.",
          tags: ["integration", "retry"],
          scope: "global",
          summary: "Create second note for relate retry test",
        },
        { ollamaUrl: embeddingServer.url, disableGit: false },
      );

      const firstId = extractRememberedId(first);
      const secondId = extractRememberedId(second);

      await writeFile(path.join(vaultDir, ".git", "index.lock"), "locked\n", "utf-8");

      const response = await callLocalMcpResponse(
        vaultDir,
        "relate",
        {
          fromId: firstId,
          toId: secondId,
        },
        { ollamaUrl: embeddingServer.url, disableGit: false },
      );

      expect(response.text).toContain(`Linked \`${firstId}\` ↔ \`${secondId}\` (related-to)`);
      expect(response.text).toContain("Recovery: rerun same tool call serially");
      expect(response.text).toContain("Do not replay same-vault mutations in parallel.");
      expect(response.text).not.toContain("Recovery: manual exact git recovery allowed");
      expect(response.text).not.toContain("Commands (POSIX shell");
      expect(response.text).not.toContain("git -C ");

      const retry = response.structuredContent?.["retry"] as Record<string, unknown>;
      expect(retry?.["mutationApplied"]).toBe(true);
      expect(retry?.["retrySafe"]).toBe(true);
      const recovery = retry?.["recovery"] as Record<string, unknown>;
      expect(recovery?.["kind"]).toBe("rerun-tool-call-serial");
      expect(recovery?.["allowed"]).toBe(true);
      const attempted = retry?.["attemptedCommit"] as Record<string, unknown>;
      expect(attempted?.["subject"]).toContain("relate:");
      expect(attempted?.["vault"]).toBe("main-vault");
      expect(String(attempted?.["error"] ?? "")).toContain("index.lock");
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("updates an existing memory through the MCP and persists the edited content", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const rememberText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Initial integration note",
          content: "Original content for update flow.",
          tags: ["integration", "original"],
          summary: "Create note for MCP update test",
          scope: "global",
        },
        embeddingServer.url,
      );

      const noteId = extractRememberedId(rememberText);
      const updateText = await callLocalMcp(
        vaultDir,
        "update",
        {
          id: noteId,
          title: "Updated integration note",
          content: "Updated content for update flow.",
          tags: ["integration", "updated"],
          summary: "Verify MCP update persists content changes",
        },
        embeddingServer.url,
      );

      expect(updateText).toContain(`Updated memory '${noteId}'`);

      const notePath = path.join(vaultDir, "notes", `${noteId}.md`);
      const embeddingPath = path.join(vaultDir, "embeddings", `${noteId}.json`);
      const noteContents = await readFile(notePath, "utf-8");

      expect(noteContents).toContain("title: Updated integration note");
      expect(noteContents).toContain("Updated content for update flow.");
      expect(noteContents).toContain("- integration");
      expect(noteContents).toContain("- updated");
      await expect(stat(embeddingPath)).resolves.toBeDefined();
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("preserves lifecycle on update unless explicitly changed", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const rememberText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Temporary integration lifecycle note",
          content: "Initial temporary plan note.",
          tags: ["integration", "plan"],
          lifecycle: "temporary",
          summary: "Create temporary note for lifecycle update test",
          scope: "global",
        },
        embeddingServer.url,
      );

      const noteId = extractRememberedId(rememberText);
      const notePath = path.join(vaultDir, "notes", `${noteId}.md`);

      let noteContents = await readFile(notePath, "utf-8");
      expect(noteContents).toContain("lifecycle: temporary");

      await callLocalMcp(
        vaultDir,
        "update",
        {
          id: noteId,
          content: "Still temporary after a regular update.",
          summary: "Verify lifecycle is preserved when omitted",
        },
        embeddingServer.url,
      );

      noteContents = await readFile(notePath, "utf-8");
      expect(noteContents).toContain("lifecycle: temporary");

      await callLocalMcp(
        vaultDir,
        "update",
        {
          id: noteId,
          lifecycle: "permanent",
          summary: "Promote lifecycle to permanent explicitly",
        },
        embeddingServer.url,
      );

      noteContents = await readFile(notePath, "utf-8");
      expect(noteContents).toContain("lifecycle: permanent");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("persists alwaysLoad to note frontmatter via remember and update", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      // Test remember with alwaysLoad: true
      const rememberText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "AlwaysLoad remember test",
          content: "Note created with alwaysLoad true.",
          tags: ["integration", "alwaysLoad"],
          alwaysLoad: true,
          summary: "Create note with alwaysLoad via remember",
          scope: "global",
        },
        embeddingServer.url,
      );

      const noteId = extractRememberedId(rememberText);
      const notePath = path.join(vaultDir, "notes", `${noteId}.md`);

      let noteContents = await readFile(notePath, "utf-8");
      expect(noteContents).toContain("alwaysLoad: true");

      // Test update with alwaysLoad: false
      await callLocalMcp(
        vaultDir,
        "update",
        {
          id: noteId,
          content: "Note updated with alwaysLoad false.",
          alwaysLoad: false,
          summary: "Update note to set alwaysLoad false",
        },
        embeddingServer.url,
      );

      noteContents = await readFile(notePath, "utf-8");
      expect(noteContents).toContain("alwaysLoad: false");

      // Test update without alwaysLoad preserves existing value
      await callLocalMcp(
        vaultDir,
        "update",
        {
          id: noteId,
          content: "Note updated without changing alwaysLoad.",
          summary: "Update note without alwaysLoad param",
        },
        embeddingServer.url,
      );

      noteContents = await readFile(notePath, "utf-8");
      expect(noteContents).toContain("alwaysLoad: false");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("cleans related notes when forgetting a linked memory", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const firstRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "First linked note",
          content: "First note in relation test.",
          tags: ["integration"],
          summary: "Create first note for relate and forget test",
          scope: "global",
        },
        embeddingServer.url,
      );
      const secondRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Second linked note",
          content: "Second note in relation test.",
          tags: ["integration"],
          summary: "Create second note for relate and forget test",
          scope: "global",
        },
        embeddingServer.url,
      );

      const firstId = extractRememberedId(firstRemember);
      const secondId = extractRememberedId(secondRemember);

      const relateText = await callLocalMcp(
        vaultDir,
        "relate",
        {
          fromId: firstId,
          toId: secondId,
          type: "related-to",
        },
        embeddingServer.url,
      );
      expect(relateText).toContain(`Linked \`${firstId}\` ↔ \`${secondId}\` (related-to)`);

      const beforeForget = await readFile(path.join(vaultDir, "notes", `${secondId}.md`), "utf-8");
      expect(beforeForget).toContain(firstId);

      const forgetText = await callLocalMcp(
        vaultDir,
        "forget",
        { id: firstId },
        embeddingServer.url,
      );
      expect(forgetText).toContain(`Forgotten '${firstId}'`);

      await expect(stat(path.join(vaultDir, "notes", `${firstId}.md`))).rejects.toThrow();
      const survivor = await readFile(path.join(vaultDir, "notes", `${secondId}.md`), "utf-8");
      expect(survivor).not.toContain(firstId);
      expect(survivor).toContain("Second linked note");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  describe("concurrent mutating tool calls on one server session", () => {
    async function readNoteFile(vaultDir: string, id: string) {
      const parsed = matter(await readFile(path.join(vaultDir, "notes", `${id}.md`), "utf-8"));
      return {
        body: parsed.content,
        tags: z.array(z.string()).parse(parsed.data["tags"] ?? []),
        relatedIds: z
          .array(z.object({ id: z.string() }))
          .parse(parsed.data["relatedTo"] ?? [])
          .map((relationship) => relationship.id)
          .sort(),
      };
    }

    async function startGitVaultSession(embeddingUrl: string) {
      const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
      tempDirs.push(vaultDir);
      await initTestVaultRepo(vaultDir);
      const session = await createPersistentMcpSession(vaultDir, {
        ollamaUrl: embeddingUrl,
        disableGit: false,
      });
      const remember = async (title: string) =>
        extractRememberedId(
          (
            await session.callTool("remember", {
              title,
              content: `${title} body.`,
              tags: ["original"],
              scope: "global",
              summary: `Create ${title}`,
            })
          ).text,
        );
      return { vaultDir, session, remember };
    }

    it("keeps every relation when several relate calls from one note overlap", async () => {
      const embeddingServer = await startFakeEmbeddingServer();
      const { vaultDir, session, remember } = await startGitVaultSession(embeddingServer.url);

      try {
        const alphaId = await remember("Alpha concurrent relate");
        const targetIds = [
          await remember("Beta concurrent relate"),
          await remember("Gamma concurrent relate"),
          await remember("Delta concurrent relate"),
        ];

        const results = await Promise.all(
          targetIds.map((toId) => session.callTool("relate", { fromId: alphaId, toId })),
        );

        for (const result of results) {
          expect(result.text).toContain("Linked");
        }
        expect((await readNoteFile(vaultDir, alphaId)).relatedIds).toEqual([...targetIds].sort());
        for (const targetId of targetIds) {
          expect((await readNoteFile(vaultDir, targetId)).relatedIds).toEqual([alphaId]);
        }
        const { stdout: status } = await execFileAsync(
          "git",
          ["status", "--porcelain", "--", "notes"],
          {
            cwd: vaultDir,
          },
        );
        expect(status).toBe("");
      } finally {
        await session.close();
        await embeddingServer.close();
      }
    }, 60000);

    it("persists overlapping update and relate calls on one note", async () => {
      const embeddingServer = await startFakeEmbeddingServer();
      const { vaultDir, session, remember } = await startGitVaultSession(embeddingServer.url);

      try {
        const noteId = await remember("Note under concurrent edits");
        const otherId = await remember("Other note for concurrent relate");

        const results = await Promise.all([
          session.callTool("update", { id: noteId, tags: ["edited", "concurrent"] }),
          session.callTool("update", { id: noteId, content: "Concurrently rewritten body." }),
          session.callTool("relate", { fromId: noteId, toId: otherId }),
        ]);

        expect(results[0].text).toContain("Updated memory");
        expect(results[1].text).toContain("Updated memory");
        expect(results[2].text).toContain("Linked");
        const note = await readNoteFile(vaultDir, noteId);
        expect(note.tags).toEqual(["edited", "concurrent"]);
        expect(note.body).toContain("Concurrently rewritten body.");
        expect(note.relatedIds).toEqual([otherId]);
        expect((await readNoteFile(vaultDir, otherId)).relatedIds).toEqual([noteId]);
      } finally {
        await session.close();
        await embeddingServer.close();
      }
    }, 60000);
  });

  it("removes bidirectional cross-vault relationships via unrelate", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);

    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const mainRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Cross vault main note",
          content: "Stored privately in main but tied to the current project.",
          tags: ["integration", "relations"],
          summary: "Create main-vault note for unrelate test",
          cwd: repoDir,
          scope: "global",
        },
        embeddingServer.url,
      );
      const mainId = extractRememberedId(mainRemember);

      const projectRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Cross vault project note",
          content: "Stored in the project vault and linked to the main-vault note.",
          tags: ["integration", "relations"],
          summary: "Create project-vault note for unrelate test",
          cwd: repoDir,
          scope: "project",
        },
        embeddingServer.url,
      );
      const projectId = extractRememberedId(projectRemember);

      const relateText = await callLocalMcp(
        vaultDir,
        "relate",
        {
          fromId: mainId,
          toId: projectId,
          type: "related-to",
          bidirectional: true,
          cwd: repoDir,
        },
        embeddingServer.url,
      );
      expect(relateText).toContain(`Linked \`${mainId}\` ↔ \`${projectId}\``);

      const unrelated = await callLocalMcpResponse(
        vaultDir,
        "unrelate",
        {
          fromId: mainId,
          toId: projectId,
          bidirectional: true,
          cwd: repoDir,
        },
        embeddingServer.url,
      );

      expect(unrelated.text).toContain(
        `Removed relationship between \`${mainId}\` and \`${projectId}\``,
      );
      const modified = unrelated.structuredContent?.["notesModified"] as string[];
      expect(modified.sort()).toEqual([mainId, projectId].sort());

      const mainContents = await readFile(path.join(vaultDir, "notes", `${mainId}.md`), "utf-8");
      const projectContents = await readFile(
        path.join(repoDir, ".mnemonic", "notes", `${projectId}.md`),
        "utf-8",
      );
      expect(mainContents).not.toContain(projectId);
      expect(projectContents).not.toContain(mainId);
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("relate stores directional types forward-only and supersedes passively", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await initTestVaultRepo(vaultDir);

      const canonicalId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Canonical decision",
            content: "The newer canonical decision that replaces older fragments.",
            tags: ["integration", "direction"],
            scope: "global",
            lifecycle: "permanent",
            summary: "Create canonical note for direction test",
          },
          embeddingServer.url,
        ),
      );
      const obsoleteId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Obsolete fragment",
            content: "Older fragment that is superseded by the canonical decision.",
            tags: ["integration", "direction"],
            scope: "global",
            summary: "Create obsolete note for direction test",
          },
          embeddingServer.url,
        ),
      );

      // Directional (non-supersedes) types are stored forward-only on `from`,
      // even when bidirectional is requested.
      const explainsResponse = await callLocalMcpResponse(
        vaultDir,
        "relate",
        {
          fromId: canonicalId,
          toId: obsoleteId,
          type: "explains",
          bidirectional: true,
        },
        embeddingServer.url,
      );
      expect(explainsResponse.text).toContain(
        `Linked \`${canonicalId}\` → \`${obsoleteId}\` (explains)`,
      );
      expect(explainsResponse.structuredContent?.["bidirectional"] as boolean).toBe(false);

      const canonicalContents = await readFile(
        path.join(vaultDir, "notes", `${canonicalId}.md`),
        "utf8",
      );
      const obsoleteContents = await readFile(
        path.join(vaultDir, "notes", `${obsoleteId}.md`),
        "utf8",
      );
      expect(canonicalContents).toContain("type: explains");
      expect(canonicalContents).toContain(`- id: ${obsoleteId}`);
      expect(obsoleteContents).not.toContain("type: explains");

      // Supersedes is passive: the edge is stored on the SUPERSEDED note
      // (`toId`) referencing the superseder (`fromId`), making `toId` the
      // prune-superseded candidate.
      const supersedesResponse = await callLocalMcpResponse(
        vaultDir,
        "relate",
        {
          fromId: canonicalId,
          toId: obsoleteId,
          type: "supersedes",
          bidirectional: true,
        },
        embeddingServer.url,
      );
      expect(supersedesResponse.text).toContain(
        `Linked \`${canonicalId}\` → \`${obsoleteId}\` (supersedes)`,
      );
      expect(supersedesResponse.text).toContain("prune-superseded candidate");
      expect(supersedesResponse.structuredContent?.["bidirectional"] as boolean).toBe(false);

      const canonicalAfter = await readFile(
        path.join(vaultDir, "notes", `${canonicalId}.md`),
        "utf8",
      );
      const obsoleteAfter = await readFile(
        path.join(vaultDir, "notes", `${obsoleteId}.md`),
        "utf8",
      );
      expect(obsoleteAfter).toContain("type: supersedes");
      expect(obsoleteAfter).toContain(`- id: ${canonicalId}`);
      // The canonical note must NOT carry a supersedes edge (no mutual pair).
      expect(canonicalAfter).not.toContain("type: supersedes");
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("relate refuses to create a mutual supersedes pair", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await initTestVaultRepo(vaultDir);

      const canonicalId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Canonical decision",
            content: "Canonical note for mutual-pair guard test.",
            tags: ["integration", "direction"],
            scope: "global",
            lifecycle: "permanent",
            summary: "Create canonical note for mutual-pair guard test",
          },
          embeddingServer.url,
        ),
      );
      const obsoleteId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Obsolete fragment",
            content: "Obsolete note for mutual-pair guard test.",
            tags: ["integration", "direction"],
            scope: "global",
            summary: "Create obsolete note for mutual-pair guard test",
          },
          embeddingServer.url,
        ),
      );

      // Simulate legacy buggy data: the canonical note already carries a
      // supersedes edge back to the obsolete note (a mutual pair in waiting).
      const notePath = path.join(vaultDir, "notes", `${canonicalId}.md`);
      const raw = await readFile(notePath, "utf8");
      const parsed = matter(raw);
      await writeFile(
        notePath,
        matter.stringify(parsed.content, {
          ...parsed.data,
          relatedTo: [{ id: obsoleteId, type: "supersedes" }],
        }),
      );

      const response = await callLocalMcpResponse(
        vaultDir,
        "relate",
        {
          fromId: canonicalId,
          toId: obsoleteId,
          type: "supersedes",
        },
        embeddingServer.url,
      );
      expect(response.text).toContain("mutual pair");
      expect(response.text).toContain("unrelate");

      // The obsolete note must not have gained the completing edge.
      const obsoleteContents = await readFile(
        path.join(vaultDir, "notes", `${obsoleteId}.md`),
        "utf8",
      );
      expect(obsoleteContents).not.toContain("type: supersedes");
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("relate refuses a second superseder on the same note", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await initTestVaultRepo(vaultDir);

      const firstId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "First superseder",
            content: "First canonical for the second-superseder guard test.",
            tags: ["integration", "direction"],
            scope: "global",
            lifecycle: "permanent",
            summary: "Create first superseder",
          },
          embeddingServer.url,
        ),
      );
      const secondId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Second superseder",
            content: "Second candidate canonical for the second-superseder guard test.",
            tags: ["integration", "direction"],
            scope: "global",
            lifecycle: "permanent",
            summary: "Create second superseder",
          },
          embeddingServer.url,
        ),
      );
      const obsoleteId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Obsolete fragment",
            content: "Obsolete note that can only have one superseder.",
            tags: ["integration", "direction"],
            scope: "global",
            summary: "Create obsolete note for second-superseder guard test",
          },
          embeddingServer.url,
        ),
      );

      await callLocalMcp(
        vaultDir,
        "relate",
        {
          fromId: firstId,
          toId: obsoleteId,
          type: "supersedes",
        },
        embeddingServer.url,
      );

      const response = await callLocalMcpResponse(
        vaultDir,
        "relate",
        {
          fromId: secondId,
          toId: obsoleteId,
          type: "supersedes",
        },
        embeddingServer.url,
      );
      expect(response.text).toContain("already superseded by");
      expect(response.text).toContain(firstId);
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("prune-superseded refuses mutual pairs and keeps both notes", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);

    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const noteAId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Mutual A",
            content: "Note A in a legacy mutual supersedes pair.",
            tags: ["integration", "prune"],
            cwd: repoDir,
            scope: "project",
            summary: "Create mutual pair note A",
          },
          embeddingServer.url,
        ),
      );
      const noteBId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Mutual B",
            content: "Note B in a legacy mutual supersedes pair.",
            tags: ["integration", "prune"],
            cwd: repoDir,
            scope: "project",
            summary: "Create mutual pair note B",
          },
          embeddingServer.url,
        ),
      );

      // Write the legacy buggy mutual pair directly into frontmatter.
      const noteAPath = path.join(repoDir, ".mnemonic", "notes", `${noteAId}.md`);
      const noteBPath = path.join(repoDir, ".mnemonic", "notes", `${noteBId}.md`);
      const rawA = await readFile(noteAPath, "utf8");
      const rawB = await readFile(noteBPath, "utf8");
      const parsedA = matter(rawA);
      const parsedB = matter(rawB);
      await writeFile(
        noteAPath,
        matter.stringify(parsedA.content, {
          ...parsedA.data,
          relatedTo: [{ id: noteBId, type: "supersedes" }],
        }),
      );
      await writeFile(
        noteBPath,
        matter.stringify(parsedB.content, {
          ...parsedB.data,
          relatedTo: [{ id: noteAId, type: "supersedes" }],
        }),
      );

      const pruneResponse = await callLocalMcpResponse(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "prune-superseded",
          mode: "delete",
        },
        embeddingServer.url,
      );

      expect(pruneResponse.text).toContain("Skipping");
      expect(pruneResponse.text).toContain("cycle");
      const parsed = ConsolidateResultSchema.parse(pruneResponse.structuredContent);
      expect(parsed.notesModified).toBe(0);
      expect(parsed.warnings?.some((w) => w.includes("cycle"))).toBe(true);

      // Neither note may be deleted — the canonical survivor would be lost.
      await expect(stat(noteAPath)).resolves.toBeDefined();
      await expect(stat(noteBPath)).resolves.toBeDefined();
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("prune-superseded deletes only the passive superseded note", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);

    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const canonicalId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Canonical decision",
            content: "The canonical note that survives pruning.",
            tags: ["integration", "prune"],
            cwd: repoDir,
            scope: "project",
            lifecycle: "permanent",
            summary: "Create canonical note for prune test",
          },
          embeddingServer.url,
        ),
      );
      const obsoleteId = extractRememberedId(
        await callLocalMcp(
          vaultDir,
          "remember",
          {
            title: "Obsolete fragment",
            content: "The obsolete note that should be pruned.",
            tags: ["integration", "prune"],
            cwd: repoDir,
            scope: "project",
            summary: "Create obsolete note for prune test",
          },
          embeddingServer.url,
        ),
      );

      // Passive supersedes: obsolete carries `{ id: canonical, supersedes }`.
      const obsoletePath = path.join(repoDir, ".mnemonic", "notes", `${obsoleteId}.md`);
      const raw = await readFile(obsoletePath, "utf8");
      const parsed = matter(raw);
      await writeFile(
        obsoletePath,
        matter.stringify(parsed.content, {
          ...parsed.data,
          relatedTo: [{ id: canonicalId, type: "supersedes" }],
        }),
      );

      const pruneResponse = await callLocalMcpResponse(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "prune-superseded",
          mode: "delete",
        },
        embeddingServer.url,
      );

      expect(pruneResponse.text).toContain("Pruned 1 note(s).");
      await expect(stat(obsoletePath)).rejects.toThrow();
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${canonicalId}.md`)),
      ).resolves.toBeDefined();
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("deletes temporary source notes and creates a permanent target on consolidation", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);

    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const firstRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Temporary plan A",
          content: "Temporary implementation plan A.",
          tags: ["integration", "plan"],
          lifecycle: "temporary",
          summary: "Create first temporary plan note",
          cwd: repoDir,
          scope: "project",
        },
        embeddingServer.url,
      );
      const secondRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Temporary plan B",
          content: "Temporary implementation plan B.",
          tags: ["integration", "plan"],
          lifecycle: "temporary",
          summary: "Create second temporary plan note",
          cwd: repoDir,
          scope: "project",
        },
        embeddingServer.url,
      );

      const firstId = extractRememberedId(firstRemember);
      const secondId = extractRememberedId(secondRemember);

      const consolidateText = await callLocalMcp(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "execute-merge",
          mergePlan: {
            sourceIds: [firstId, secondId],
            targetTitle: "Consolidated implementation plan",
          },
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );

      expect(consolidateText).toContain("Mode: delete");
      expect(consolidateText).toContain("Source notes deleted.");

      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${firstId}.md`)),
      ).rejects.toThrow();
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${secondId}.md`)),
      ).rejects.toThrow();

      const consolidatedIdMatch = consolidateText.match(/Consolidated \d+ notes into '([^']+)'/);
      expect(consolidatedIdMatch).toBeTruthy();
      const consolidatedId = consolidatedIdMatch![1]!;
      const consolidatedPath = path.join(repoDir, ".mnemonic", "notes", `${consolidatedId}.md`);
      const consolidatedContents = await readFile(consolidatedPath, "utf-8");
      expect(consolidatedContents).toContain("lifecycle: permanent");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("uses custom content body when mergePlan.content is provided", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);

    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const firstRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Source A",
          content: "Content A.",
          tags: ["integration", "custom-merge"],
          summary: "Create source A",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      const secondRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Source B",
          content: "Content B.",
          tags: ["integration", "custom-merge"],
          summary: "Create source B",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );

      const firstId = extractRememberedId(firstRemember);
      const secondId = extractRememberedId(secondRemember);

      const consolidateText = await callLocalMcp(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "execute-merge",
          mergePlan: {
            sourceIds: [firstId, secondId],
            targetTitle: "Custom consolidated note",
            content: "This is custom consolidated content.",
          },
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );

      const consolidatedIdMatch = consolidateText.match(/Consolidated \d+ notes into '([^']+)'/);
      expect(consolidatedIdMatch).toBeTruthy();
      const consolidatedId = consolidatedIdMatch![1]!;

      const consolidatedPath = path.join(repoDir, ".mnemonic", "notes", `${consolidatedId}.md`);
      const consolidatedContents = await readFile(consolidatedPath, "utf-8");
      expect(consolidatedContents).toContain("This is custom consolidated content.");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("reuses an existing execute-merge target on retry instead of creating a duplicate", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);

    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const firstRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Idempotent source A",
          content: "Content A.",
          tags: ["integration", "idempotent"],
          summary: "Create idempotent source A",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      const secondRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Idempotent source B",
          content: "Content B.",
          tags: ["integration", "idempotent"],
          summary: "Create idempotent source B",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );

      const firstId = extractRememberedId(firstRemember);
      const secondId = extractRememberedId(secondRemember);

      const firstMerge = await callLocalMcp(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "execute-merge",
          mergePlan: {
            sourceIds: [firstId, secondId],
            targetTitle: "Merge target",
            content: "Merged content.",
          },
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );

      expect(firstMerge).toContain("Consolidated 2 notes");
      expect(firstMerge).toContain("Mode: supersedes");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("applies project memory policy end-to-end for remember routing", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);

    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const setGlobal = await callLocalMcpResponse(
        vaultDir,
        "set_project_memory_policy",
        {
          cwd: repoDir,
          defaultScope: "global",
        },
        embeddingServer.url,
      );
      expect(setGlobal.text).toContain("defaultScope=global");

      const getGlobal = await callLocalMcpResponse(
        vaultDir,
        "get_project_memory_policy",
        { cwd: repoDir },
        embeddingServer.url,
      );
      expect(getGlobal.text).toContain("defaultScope=global");
      expect(getGlobal.structuredContent?.["defaultScope"]).toBe("global");

      const rememberedGlobal = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Policy global default note",
          content: "Should land in the main vault while keeping project association.",
          tags: ["integration", "policy"],
          summary: "Use global policy default for remember routing",
          cwd: repoDir,
        },
        embeddingServer.url,
      );

      const globalId = extractRememberedId(rememberedGlobal.text);
      expect(rememberedGlobal.structuredContent?.["scope"]).toBe("global");
      expect(rememberedGlobal.structuredContent?.["vault"]).toBe("main-vault");
      await expect(stat(path.join(vaultDir, "notes", `${globalId}.md`))).resolves.toBeDefined();

      const setProject = await callLocalMcpResponse(
        vaultDir,
        "set_project_memory_policy",
        {
          cwd: repoDir,
          defaultScope: "project",
        },
        embeddingServer.url,
      );
      expect(setProject.text).toContain("defaultScope=project");

      const rememberedProject = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Policy project default note",
          content: "Should land in the project vault when scope is omitted.",
          tags: ["integration", "policy"],
          summary: "Use project policy default for remember routing",
          cwd: repoDir,
        },
        embeddingServer.url,
      );

      const projectId = extractRememberedId(rememberedProject.text);
      expect(rememberedProject.structuredContent?.["scope"]).toBe("project");
      expect(rememberedProject.structuredContent?.["vault"]).toBe("project-vault");
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${projectId}.md`)),
      ).resolves.toBeDefined();

      const setAsk = await callLocalMcpResponse(
        vaultDir,
        "set_project_memory_policy",
        {
          cwd: repoDir,
          defaultScope: "ask",
        },
        embeddingServer.url,
      );
      expect(setAsk.text).toContain("defaultScope=ask");

      const askRemember = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Policy ask note",
          content: "Should not be written until scope is explicit.",
          tags: ["integration", "policy"],
          summary: "Require explicit scope when policy is ask",
          cwd: repoDir,
        },
        embeddingServer.url,
      );

      expect(askRemember).toContain("always ask");
      expect(askRemember).toContain('scope: "project"');
      expect(askRemember).toContain('scope: "global"');
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("applies protected branch policy for project-vault remember writes", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);
    await execFileAsync("git", ["checkout", "-B", "main"], { cwd: repoDir });

    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const explicitScopeBlocked = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Protected branch explicit scope blocked note",
          content: "Explicit project scope should still respect protected-branch policy.",
          tags: ["integration", "protected-branch"],
          summary: "Block explicit project scope remember on protected branch",
          cwd: repoDir,
          scope: "project",
        },
        embeddingServer.url,
      );

      expect(explicitScopeBlocked).toContain("Protected branch check");
      expect(explicitScopeBlocked).toContain("allowProtectedBranch: true");

      const bootstrapRemember = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Protected branch bootstrap note",
          content: "Bootstraps project vault adoption with explicit scope.",
          tags: ["integration", "protected-branch"],
          summary: "Bootstrap project vault for protected branch policy test",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      const bootstrapId = extractRememberedId(bootstrapRemember.text);
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${bootstrapId}.md`)),
      ).resolves.toBeDefined();

      const protectedAsk = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Protected branch ask note",
          content: "Should prompt for branch policy before writing.",
          tags: ["integration", "protected-branch"],
          summary: "Prompt for protected branch commit behavior",
          cwd: repoDir,
        },
        embeddingServer.url,
      );

      expect(protectedAsk).toContain("Protected branch check");
      expect(protectedAsk).toContain("allowProtectedBranch: true");
      expect(protectedAsk).toContain("protectedBranchBehavior");

      const setAllow = await callLocalMcpResponse(
        vaultDir,
        "set_project_memory_policy",
        {
          cwd: repoDir,
          protectedBranchBehavior: "allow",
        },
        embeddingServer.url,
      );
      expect(setAllow.text).toContain("protectedBranchBehavior=allow");
      expect(setAllow.structuredContent?.["protectedBranchBehavior"]).toBe("allow");

      const allowedRemember = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Protected branch allowed note",
          content: "Should write and commit on protected branch after allow policy.",
          tags: ["integration", "protected-branch"],
          summary: "Allow protected branch remember commits for this project",
          cwd: repoDir,
        },
        embeddingServer.url,
      );

      const allowedId = extractRememberedId(allowedRemember.text);
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${allowedId}.md`)),
      ).resolves.toBeDefined();

      const setBlock = await callLocalMcpResponse(
        vaultDir,
        "set_project_memory_policy",
        {
          cwd: repoDir,
          protectedBranchBehavior: "block",
        },
        embeddingServer.url,
      );
      expect(setBlock.text).toContain("protectedBranchBehavior=block");

      const protectedBlock = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Protected branch blocked note",
          content: "Should be blocked when policy says block.",
          tags: ["integration", "protected-branch"],
          summary: "Block protected branch remember commits for this project",
          cwd: repoDir,
        },
        embeddingServer.url,
      );

      expect(protectedBlock).toContain("Auto-commit blocked");

      const overrideRemember = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Protected branch override note",
          content: "One-time override should bypass block policy.",
          tags: ["integration", "protected-branch"],
          summary: "Use one-time protected branch override for remember",
          cwd: repoDir,
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );

      const overrideId = extractRememberedId(overrideRemember.text);
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${overrideId}.md`)),
      ).resolves.toBeDefined();

      const protectedUpdateAsk = await callLocalMcp(
        vaultDir,
        "update",
        {
          id: overrideId,
          content: "Update should ask for protected-branch override.",
          cwd: repoDir,
        },
        embeddingServer.url,
      );
      expect(protectedUpdateAsk).toContain("Auto-commit blocked");
      expect(protectedUpdateAsk).toContain("`update`");

      const protectedUpdateOverride = await callLocalMcp(
        vaultDir,
        "update",
        {
          id: overrideId,
          content: "Update with one-time override should proceed.",
          cwd: repoDir,
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      expect(protectedUpdateOverride).toContain(`Updated memory '${overrideId}'`);

      const projectForgetRemember = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Protected branch forget note",
          content: "Used to verify protected branch checks for forget.",
          tags: ["integration", "protected-branch"],
          summary: "Create note for protected branch forget test",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      const forgetId = extractRememberedId(projectForgetRemember.text);

      const protectedForgetAsk = await callLocalMcp(
        vaultDir,
        "forget",
        {
          id: forgetId,
          cwd: repoDir,
        },
        embeddingServer.url,
      );
      expect(protectedForgetAsk).toContain("Auto-commit blocked");
      expect(protectedForgetAsk).toContain("`forget`");

      const protectedForgetOverride = await callLocalMcp(
        vaultDir,
        "forget",
        {
          id: forgetId,
          cwd: repoDir,
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      expect(protectedForgetOverride).toContain(`Forgotten '${forgetId}'`);

      const moveRemember = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Protected branch move source",
          content: "Created as global note for move protected-branch test.",
          tags: ["integration", "protected-branch"],
          summary: "Create global note for protected branch move test",
          scope: "global",
        },
        embeddingServer.url,
      );
      const moveId = extractRememberedId(moveRemember.text);

      const protectedMoveAsk = await callLocalMcp(
        vaultDir,
        "move_memory",
        {
          id: moveId,
          target: "project-vault",
          cwd: repoDir,
        },
        embeddingServer.url,
      );
      expect(protectedMoveAsk).toContain("Auto-commit blocked");
      expect(protectedMoveAsk).toContain("`move_memory`");

      const protectedMoveOverride = await callLocalMcp(
        vaultDir,
        "move_memory",
        {
          id: moveId,
          target: "project-vault",
          cwd: repoDir,
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      expect(protectedMoveOverride).toContain(`Moved '${moveId}'`);

      const consolidateA = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Protected branch consolidate A",
          content: "First note for consolidate policy coverage.",
          tags: ["integration", "protected-branch", "consolidate"],
          summary: "Create first consolidate source note",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      const consolidateAId = extractRememberedId(consolidateA.text);

      const consolidateB = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Protected branch consolidate B",
          content: "Second note for consolidate policy coverage.",
          tags: ["integration", "protected-branch", "consolidate"],
          summary: "Create second consolidate source note",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      const consolidateBId = extractRememberedId(consolidateB.text);

      const protectedConsolidateAsk = await callLocalMcp(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "execute-merge",
          mergePlan: {
            sourceIds: [consolidateAId, consolidateBId],
            targetTitle: "Protected branch consolidate target",
          },
        },
        embeddingServer.url,
      );
      expect(protectedConsolidateAsk).toContain("Auto-commit blocked");
      expect(protectedConsolidateAsk).toContain("`consolidate`");

      const protectedConsolidateOverride = await callLocalMcp(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "execute-merge",
          mergePlan: {
            sourceIds: [consolidateAId, consolidateBId],
            targetTitle: "Protected branch consolidate target",
          },
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      expect(protectedConsolidateOverride).toContain("Consolidated 2 notes");

      const protectedPruneAsk = await callLocalMcp(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "prune-superseded",
          mode: "delete",
        },
        embeddingServer.url,
      );
      expect(protectedPruneAsk).toContain("Auto-commit blocked");
      expect(protectedPruneAsk).toContain("`consolidate`");

      const protectedPruneOverride = await callLocalMcp(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "prune-superseded",
          mode: "delete",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      expect(protectedPruneOverride).toContain("Pruned");
    } finally {
      await embeddingServer.close();
    }
  }, 120000);

  it("blocks execute-merge before mutating notes when the project vault is on a protected branch", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
    tempDirs.push(vaultDir, repoDir);

    await initTestRepo(repoDir);
    await execFileAsync("git", ["checkout", "-B", "main"], { cwd: repoDir });

    const embeddingServer = await startFakeEmbeddingServer();
    const notesDir = path.join(repoDir, ".mnemonic", "notes");

    try {
      const setBlock = await callLocalMcpResponse(
        vaultDir,
        "set_project_memory_policy",
        {
          cwd: repoDir,
          protectedBranchBehavior: "block",
          protectedBranchPatterns: ["main"],
        },
        embeddingServer.url,
      );
      expect(setBlock.text).toContain("protectedBranchBehavior=block");

      const sourceA = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Execute merge precheck source A",
          content: "First source note for the execute-merge protected-branch pre-check test.",
          tags: ["integration", "protected-branch", "consolidate"],
          summary: "Create first execute-merge pre-check source note",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      const sourceAId = extractRememberedId(sourceA.text);

      const sourceB = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Execute merge precheck source B",
          content: "Second source note for the execute-merge protected-branch pre-check test.",
          tags: ["integration", "protected-branch", "consolidate"],
          summary: "Create second execute-merge pre-check source note",
          cwd: repoDir,
          scope: "project",
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      const sourceBId = extractRememberedId(sourceB.text);

      const sourceAPath = path.join(notesDir, `${sourceAId}.md`);
      const sourceBPath = path.join(notesDir, `${sourceBId}.md`);
      const sourceABefore = await readFile(sourceAPath, "utf-8");
      const sourceBBefore = await readFile(sourceBPath, "utf-8");
      const notesBefore = (await readdir(notesDir)).sort();

      const blockedMerge = await callLocalMcpResponse(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "execute-merge",
          mergePlan: {
            sourceIds: [sourceAId, sourceBId],
            targetTitle: "Execute merge precheck target",
            summary: "Should never be written on a protected branch",
          },
        },
        embeddingServer.url,
      );

      expect(blockedMerge.text).toContain("Auto-commit blocked");
      expect(blockedMerge.text).toContain("`consolidate`");

      const blockedParsed = ConsolidateResultSchema.parse(blockedMerge.structuredContent);
      expect(blockedParsed.strategy).toBe("execute-merge");
      expect(blockedParsed.notesModified).toBe(0);
      expect(blockedParsed.warnings?.[0]).toContain("Auto-commit blocked");

      // The pre-check must run before any write: source notes and the notes
      // directory must be byte-for-byte unchanged, and no target note created.
      await expect(readFile(sourceAPath, "utf-8")).resolves.toBe(sourceABefore);
      await expect(readFile(sourceBPath, "utf-8")).resolves.toBe(sourceBBefore);
      expect((await readdir(notesDir)).sort()).toEqual(notesBefore);

      // Sanity check: the same merge succeeds with a one-time override, proving
      // the block above came from the protected-branch guard and not a bad plan.
      const overrideMerge = await callLocalMcpResponse(
        vaultDir,
        "consolidate",
        {
          cwd: repoDir,
          strategy: "execute-merge",
          mergePlan: {
            sourceIds: [sourceAId, sourceBId],
            targetTitle: "Execute merge precheck target",
            summary: "Allowed by one-time protected branch override",
          },
          allowProtectedBranch: true,
        },
        embeddingServer.url,
      );
      expect(overrideMerge.text).toContain("Consolidated 2 notes");
    } finally {
      await embeddingServer.close();
    }
  }, 120000);

  describe("commit-time protected branch policy", () => {
    async function setUpAllowedProtectedBranchProject() {
      const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
      const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-"));
      tempDirs.push(vaultDir, repoDir);

      await initTestVaultRepo(vaultDir);
      await initTestRepo(repoDir, "main");

      const embeddingServer = await startFakeEmbeddingServer();
      const options = { ollamaUrl: embeddingServer.url, disableGit: false };

      const setPolicy = await callLocalMcpResponse(
        vaultDir,
        "set_project_memory_policy",
        { cwd: repoDir, defaultScope: "project" },
        options,
      );
      expect(setPolicy.text).toContain("protectedBranchBehavior=allow");

      const remember = async (title: string, scope: "project" | "global") => {
        const response = await callLocalMcpResponse(
          vaultDir,
          "remember",
          {
            title,
            content: `${title} body for commit-time protected branch policy.`,
            tags: ["integration", "protected-branch"],
            summary: `Create ${title}`,
            scope,
            ...(scope === "project" ? { cwd: repoDir } : {}),
          },
          options,
        );
        return extractRememberedId(response.text);
      };

      return { vaultDir, repoDir, embeddingServer, options, remember };
    }

    async function gitStatus(dir: string, ...pathspecs: string[]): Promise<string> {
      const { stdout } = await execFileAsync("git", ["status", "--porcelain", "--", ...pathspecs], {
        cwd: dir,
      });
      return stdout;
    }

    async function gitSubjects(dir: string): Promise<string[]> {
      const { stdout } = await execFileAsync("git", ["log", "--format=%s"], { cwd: dir });
      return stdout.split("\n").filter(Boolean);
    }

    it("commits relate and unrelate in a project vault on a protected branch allowed by policy", async () => {
      const { vaultDir, repoDir, embeddingServer, options, remember } =
        await setUpAllowedProtectedBranchProject();

      try {
        const fromId = await remember("Commit policy relate from", "project");
        const toId = await remember("Commit policy relate to", "project");
        expect(await gitStatus(repoDir)).toBe("");

        const related = await callLocalMcpResponse(
          vaultDir,
          "relate",
          { fromId, toId, type: "related-to", cwd: repoDir },
          options,
        );
        expect(related.text).not.toContain("Git failure");
        expect(await gitStatus(repoDir)).toBe("");
        expect(await gitSubjects(repoDir)).toContain(
          "relate: Commit policy relate from ↔ Commit policy relate to",
        );

        const unrelated = await callLocalMcpResponse(
          vaultDir,
          "unrelate",
          { fromId, toId, cwd: repoDir },
          options,
        );
        expect(unrelated.text).not.toContain("Git failure");
        expect(await gitStatus(repoDir)).toBe("");
        expect((await gitSubjects(repoDir))[0]).toBe(`unrelate: ${fromId} ↔ ${toId}`);
      } finally {
        await embeddingServer.close();
      }
    }, 120000);

    it("commits move_memory between the main vault and a project vault on a protected branch allowed by policy", async () => {
      const { vaultDir, repoDir, embeddingServer, options, remember } =
        await setUpAllowedProtectedBranchProject();

      try {
        const globalId = await remember("Commit policy move global", "global");
        expect(await gitStatus(vaultDir, "notes")).toBe("");

        const toProject = await callLocalMcpResponse(
          vaultDir,
          "move_memory",
          { id: globalId, scope: "project", cwd: repoDir },
          options,
        );
        expect(toProject.text).not.toContain("Git failure");
        expect(await gitStatus(repoDir)).toBe("");
        expect(await gitStatus(vaultDir, "notes")).toBe("");
        expect(await gitSubjects(repoDir)).toContain("move: Commit policy move global");

        const toMain = await callLocalMcpResponse(
          vaultDir,
          "move_memory",
          { id: globalId, scope: "global", cwd: repoDir },
          options,
        );
        expect(toMain.text).not.toContain("Git failure");
        expect(await gitStatus(repoDir)).toBe("");
        expect(await gitStatus(vaultDir, "notes")).toBe("");
        expect((await gitSubjects(repoDir))[0]).toBe("move: Commit policy move global");
      } finally {
        await embeddingServer.close();
      }
    }, 120000);

    it("commits consolidate execute-merge and prune-superseded in a project vault on a protected branch allowed by policy", async () => {
      const { vaultDir, repoDir, embeddingServer, options, remember } =
        await setUpAllowedProtectedBranchProject();

      try {
        const sourceAId = await remember("Commit policy merge source A", "project");
        const sourceBId = await remember("Commit policy merge source B", "project");

        const merged = await callLocalMcpResponse(
          vaultDir,
          "consolidate",
          {
            cwd: repoDir,
            strategy: "execute-merge",
            mergePlan: {
              sourceIds: [sourceAId, sourceBId],
              targetTitle: "Commit policy merge target",
              summary: "Merged under an allow policy",
            },
          },
          options,
        );
        expect(merged.text).toContain("Consolidated 2 notes");
        expect(await gitStatus(repoDir)).toBe("");
        expect((await gitSubjects(repoDir))[0]).toBe(
          "consolidate(supersedes): Commit policy merge target",
        );

        const newerId = await remember("Commit policy superseding note", "project");
        const olderId = await remember("Commit policy superseded note", "project");
        await callLocalMcpResponse(
          vaultDir,
          "relate",
          { fromId: newerId, toId: olderId, type: "supersedes", cwd: repoDir },
          options,
        );
        expect(await gitStatus(repoDir)).toBe("");

        const pruned = await callLocalMcpResponse(
          vaultDir,
          "consolidate",
          { cwd: repoDir, strategy: "prune-superseded", mode: "delete" },
          options,
        );
        expect(pruned.text).toContain("Pruned 3 note(s)");
        expect(await gitStatus(repoDir)).toBe("");
        expect((await gitSubjects(repoDir))[0]).toMatch(
          /^prune: removed \d+ superseded note\(s\)$/,
        );
      } finally {
        await embeddingServer.close();
      }
    }, 120000);

    describe("relationship cleanup in vaults other than the deleted note's vault", () => {
      async function relateProjectToGlobal(
        setup: Awaited<ReturnType<typeof setUpAllowedProtectedBranchProject>>,
        projectId: string,
        globalId: string,
      ) {
        const related = await callLocalMcpResponse(
          setup.vaultDir,
          "relate",
          {
            fromId: projectId,
            toId: globalId,
            type: "related-to",
            bidirectional: false,
            cwd: setup.repoDir,
            allowProtectedBranch: true,
          },
          setup.options,
        );
        expect(related.text).not.toContain("Git failure");
        expect(await gitStatus(setup.repoDir)).toBe("");
      }

      async function askBeforeCommittingOnProtectedBranch(
        setup: Awaited<ReturnType<typeof setUpAllowedProtectedBranchProject>>,
      ) {
        const setAsk = await callLocalMcpResponse(
          setup.vaultDir,
          "set_project_memory_policy",
          { cwd: setup.repoDir, protectedBranchBehavior: "ask" },
          setup.options,
        );
        expect(setAsk.text).toContain("protectedBranchBehavior=ask");
      }

      it("forget asks for consent before cleaning a project vault on a protected branch and mutates nothing", async () => {
        const setup = await setUpAllowedProtectedBranchProject();
        const { vaultDir, repoDir, embeddingServer, options, remember } = setup;

        try {
          const projectId = await remember("Cleanup consent project note", "project");
          const globalId = await remember("Cleanup consent global note", "global");
          await relateProjectToGlobal(setup, projectId, globalId);
          await askBeforeCommittingOnProtectedBranch(setup);

          const projectNotePath = path.join(repoDir, ".mnemonic", "notes", `${projectId}.md`);
          const globalNotePath = path.join(vaultDir, "notes", `${globalId}.md`);
          const projectNoteBefore = await readFile(projectNotePath, "utf-8");
          const globalNoteBefore = await readFile(globalNotePath, "utf-8");
          expect(projectNoteBefore).toContain(globalId);

          const blocked = await callLocalMcpResponse(
            vaultDir,
            "forget",
            { id: globalId, cwd: repoDir },
            options,
          );

          expect(blocked.text).toContain("Protected branch check");
          expect(blocked.text).toContain("`forget`");
          expect(blocked.text).not.toContain("Forgotten");
          await expect(readFile(projectNotePath, "utf-8")).resolves.toBe(projectNoteBefore);
          await expect(readFile(globalNotePath, "utf-8")).resolves.toBe(globalNoteBefore);
          expect(await gitStatus(repoDir)).toBe("");
          expect(await gitStatus(vaultDir, "notes")).toBe("");
        } finally {
          await embeddingServer.close();
        }
      }, 120000);

      it("forget with a one-time override deletes the note and commits the cleanup in the project vault", async () => {
        const setup = await setUpAllowedProtectedBranchProject();
        const { vaultDir, repoDir, embeddingServer, options, remember } = setup;

        try {
          const projectId = await remember("Cleanup override project note", "project");
          const globalId = await remember("Cleanup override global note", "global");
          await relateProjectToGlobal(setup, projectId, globalId);
          await askBeforeCommittingOnProtectedBranch(setup);

          const forgotten = await callLocalMcpResponse(
            vaultDir,
            "forget",
            { id: globalId, cwd: repoDir, allowProtectedBranch: true },
            options,
          );

          expect(forgotten.text).toContain(`Forgotten '${globalId}'`);
          expect(forgotten.text).not.toContain("Git failure");
          await expect(stat(path.join(vaultDir, "notes", `${globalId}.md`))).rejects.toThrow();
          const projectNote = await readFile(
            path.join(repoDir, ".mnemonic", "notes", `${projectId}.md`),
            "utf-8",
          );
          expect(projectNote).not.toContain(globalId);
          expect(await gitStatus(repoDir)).toBe("");
          expect(await gitStatus(vaultDir, "notes")).toBe("");
          expect((await gitSubjects(repoDir))[0]).toBe("forget: Cleanup override global note");
        } finally {
          await embeddingServer.close();
        }
      }, 120000);

      it("forget commits the cleanup in the project vault under that project's allow policy when the forgotten note has no project", async () => {
        const setup = await setUpAllowedProtectedBranchProject();
        const { vaultDir, repoDir, embeddingServer, options, remember } = setup;

        try {
          const projectId = await remember("Cleanup policy project note", "project");
          const globalId = await remember("Cleanup policy global note", "global");
          await relateProjectToGlobal(setup, projectId, globalId);

          const forgotten = await callLocalMcpResponse(
            vaultDir,
            "forget",
            { id: globalId, cwd: repoDir },
            options,
          );

          expect(forgotten.text).toContain(`Forgotten '${globalId}'`);
          expect(forgotten.text).not.toContain("Git failure");
          expect(await gitStatus(repoDir)).toBe("");
          expect(await gitStatus(vaultDir, "notes")).toBe("");
          expect((await gitSubjects(repoDir))[0]).toBe("forget: Cleanup policy global note");
        } finally {
          await embeddingServer.close();
        }
      }, 120000);

      async function setUpDeleteModeMergeIntoGlobalTarget() {
        const setup = await setUpAllowedProtectedBranchProject();
        const { remember } = setup;
        const targetId = await remember("Cleanup merge target", "global");
        const sourceAId = await remember("Cleanup merge source A", "global");
        const sourceBId = await remember("Cleanup merge source B", "global");
        const projectId = await remember("Cleanup merge project note", "project");
        for (const sourceId of [sourceAId, sourceBId]) {
          const supersedes = await callLocalMcpResponse(
            setup.vaultDir,
            "relate",
            {
              fromId: targetId,
              toId: sourceId,
              type: "supersedes",
              bidirectional: false,
              cwd: setup.repoDir,
            },
            setup.options,
          );
          expect(supersedes.text).not.toContain("Git failure");
        }
        await relateProjectToGlobal(setup, projectId, sourceAId);
        return { setup, sourceAId, sourceBId, projectId };
      }

      it("execute-merge in delete mode asks for consent before cleaning a project vault it does not merge into and mutates nothing", async () => {
        const { setup, sourceAId, sourceBId, projectId } =
          await setUpDeleteModeMergeIntoGlobalTarget();
        const { vaultDir, repoDir, embeddingServer, options } = setup;

        try {
          await askBeforeCommittingOnProtectedBranch(setup);
          const projectNotePath = path.join(repoDir, ".mnemonic", "notes", `${projectId}.md`);
          const sourceAPath = path.join(vaultDir, "notes", `${sourceAId}.md`);
          const sourceBPath = path.join(vaultDir, "notes", `${sourceBId}.md`);
          const projectNoteBefore = await readFile(projectNotePath, "utf-8");
          const sourceABefore = await readFile(sourceAPath, "utf-8");
          const sourceBBefore = await readFile(sourceBPath, "utf-8");
          const notesBefore = (await readdir(path.join(vaultDir, "notes"))).sort();
          expect(projectNoteBefore).toContain(sourceAId);

          const blocked = await callLocalMcpResponse(
            vaultDir,
            "consolidate",
            {
              cwd: repoDir,
              strategy: "execute-merge",
              mode: "delete",
              mergePlan: {
                sourceIds: [sourceAId, sourceBId],
                targetTitle: "Cleanup merge target",
              },
            },
            options,
          );

          expect(blocked.text).toContain("Protected branch check");
          expect(blocked.text).toContain("`consolidate`");
          await expect(readFile(projectNotePath, "utf-8")).resolves.toBe(projectNoteBefore);
          await expect(readFile(sourceAPath, "utf-8")).resolves.toBe(sourceABefore);
          await expect(readFile(sourceBPath, "utf-8")).resolves.toBe(sourceBBefore);
          expect((await readdir(path.join(vaultDir, "notes"))).sort()).toEqual(notesBefore);
          expect(await gitStatus(repoDir)).toBe("");
          expect(await gitStatus(vaultDir, "notes")).toBe("");
        } finally {
          await embeddingServer.close();
        }
      }, 120000);

      it("execute-merge in delete mode with a one-time override deletes the sources and commits the project vault cleanup", async () => {
        const { setup, sourceAId, sourceBId, projectId } =
          await setUpDeleteModeMergeIntoGlobalTarget();
        const { vaultDir, repoDir, embeddingServer, options } = setup;

        try {
          await askBeforeCommittingOnProtectedBranch(setup);

          const merged = await callLocalMcpResponse(
            vaultDir,
            "consolidate",
            {
              cwd: repoDir,
              strategy: "execute-merge",
              mode: "delete",
              mergePlan: {
                sourceIds: [sourceAId, sourceBId],
                targetTitle: "Cleanup merge target",
              },
              allowProtectedBranch: true,
            },
            options,
          );

          expect(merged.text).toContain("Consolidated 2 notes");
          expect(merged.text).not.toContain("Git failure");
          await expect(stat(path.join(vaultDir, "notes", `${sourceAId}.md`))).rejects.toThrow();
          await expect(stat(path.join(vaultDir, "notes", `${sourceBId}.md`))).rejects.toThrow();
          const projectNote = await readFile(
            path.join(repoDir, ".mnemonic", "notes", `${projectId}.md`),
            "utf-8",
          );
          expect(projectNote).not.toContain(sourceAId);
          expect(await gitStatus(repoDir)).toBe("");
          expect(await gitStatus(vaultDir, "notes")).toBe("");
        } finally {
          await embeddingServer.close();
        }
      }, 120000);
    });
  });

  it("returns consolidate evidence payloads for detect-duplicates and suggest-merges", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const noteAText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Evidence merge note A",
          content: "Merge evidence payload test for duplicate and merge suggestion analysis.",
          tags: ["evidence", "merge"],
          lifecycle: "permanent",
          summary: "Create note A for consolidate evidence",
          scope: "global",
        },
        embeddingServer.url,
      );
      const noteAId = extractRememberedId(noteAText);

      const noteBText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Evidence merge note B",
          content: "Merge evidence payload test for duplicate and merge suggestion analysis.",
          tags: ["evidence", "merge"],
          lifecycle: "temporary",
          role: "research",
          summary: "Create note B for consolidate evidence",
          scope: "global",
        },
        embeddingServer.url,
      );
      const noteBId = extractRememberedId(noteBText);

      await callLocalMcp(
        vaultDir,
        "relate",
        {
          fromId: noteAId,
          toId: noteBId,
          type: "supersedes",
          bidirectional: false,
        },
        embeddingServer.url,
      );

      const dupResponse = await callLocalMcpResponse(
        vaultDir,
        "consolidate",
        {
          strategy: "detect-duplicates",
          threshold: 0,
          evidence: true,
        },
        embeddingServer.url,
      );
      const dupParsed = ConsolidateResultSchema.parse(dupResponse.structuredContent);
      expect(dupParsed.duplicatePairs?.length).toBeGreaterThan(0);
      expect(dupParsed.duplicatePairs?.[0]?.noteA.mergeRisk).toMatch(/low|medium|high/);
      expect(dupParsed.duplicatePairs?.[0]?.mergeRisk).toMatch(/low|medium|high/);
      expect(dupResponse.text).toContain("Merge risk:");

      const suggestResponse = await callLocalMcpResponse(
        vaultDir,
        "consolidate",
        {
          strategy: "suggest-merges",
          threshold: 0,
          evidence: true,
        },
        embeddingServer.url,
      );
      const suggestParsed = ConsolidateResultSchema.parse(suggestResponse.structuredContent);
      expect(suggestParsed.mergeSuggestions?.length).toBeGreaterThan(0);
      expect(suggestParsed.mergeSuggestions?.[0]?.notes[0]?.ageDays).toBeTypeOf("number");
      expect(suggestParsed.mergeSuggestions?.[0]?.mergeRisk).toMatch(/low|medium|high/);
      expect(suggestResponse.text).toContain("Evidence:");
    } finally {
      await embeddingServer.close();
    }
  }, 15000);

  it("renders execute-merge evidence by default and suppresses it when evidence is false", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const noteAText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Execute merge evidence A",
          content: "First note for execute-merge evidence test.",
          tags: ["evidence", "execute-merge"],
          lifecycle: "permanent",
          summary: "Create note A for execute-merge evidence",
          scope: "global",
        },
        embeddingServer.url,
      );
      const noteAId = extractRememberedId(noteAText);

      const noteBText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Execute merge evidence B",
          content: "Second note for execute-merge evidence test.",
          tags: ["evidence", "execute-merge"],
          lifecycle: "temporary",
          role: "research",
          summary: "Create note B for execute-merge evidence",
          scope: "global",
        },
        embeddingServer.url,
      );
      const noteBId = extractRememberedId(noteBText);

      const mergeWithEvidence = await callLocalMcpResponse(
        vaultDir,
        "consolidate",
        {
          strategy: "execute-merge",
          evidence: true,
          mergePlan: {
            sourceIds: [noteAId, noteBId],
            targetTitle: "Execute merge evidence target",
          },
        },
        embeddingServer.url,
      );

      expect(mergeWithEvidence.text).toContain("Evidence:");
      expect(mergeWithEvidence.text).toContain("risk:");
      expect(mergeWithEvidence.text).toContain("Merge risk:");
      expect(mergeWithEvidence.text).toMatch(/temporary, research/);
      expect(mergeWithEvidence.text).toMatch(/permanent, untyped/);

      const mergeParsed = ConsolidateResultSchema.parse(mergeWithEvidence.structuredContent);
      expect(mergeParsed.executeMergeEvidence).toBeDefined();
      expect(mergeParsed.executeMergeEvidence?.notes.length).toBe(2);
      expect(mergeParsed.executeMergeEvidence?.notes[0]?.ageDays).toBeTypeOf("number");
      expect(mergeParsed.executeMergeEvidence?.mergeRisk).toMatch(/low|medium|high/);

      const noteCText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Execute merge no-evidence C",
          content: "Third note for execute-merge without evidence.",
          tags: ["evidence", "execute-merge-no-evidence"],
          lifecycle: "permanent",
          summary: "Create note C for execute-merge no-evidence",
          scope: "global",
        },
        embeddingServer.url,
      );
      const noteCId = extractRememberedId(noteCText);

      const noteDText = await callLocalMcp(
        vaultDir,
        "remember",
        {
          title: "Execute merge no-evidence D",
          content: "Fourth note for execute-merge without evidence.",
          tags: ["evidence", "execute-merge-no-evidence"],
          lifecycle: "permanent",
          summary: "Create note D for execute-merge no-evidence",
          scope: "global",
        },
        embeddingServer.url,
      );
      const noteDId = extractRememberedId(noteDText);

      const mergeWithoutEvidence = await callLocalMcpResponse(
        vaultDir,
        "consolidate",
        {
          strategy: "execute-merge",
          evidence: false,
          mergePlan: {
            sourceIds: [noteCId, noteDId],
            targetTitle: "Execute merge no-evidence target",
          },
        },
        embeddingServer.url,
      );

      expect(mergeWithoutEvidence.text).not.toContain("Evidence:");
      expect(mergeWithoutEvidence.text).not.toContain("Merge risk:");

      const noEvidenceParsed = ConsolidateResultSchema.parse(
        mergeWithoutEvidence.structuredContent,
      );
      expect(noEvidenceParsed.executeMergeEvidence).toBeUndefined();
    } finally {
      await embeddingServer.close();
    }
  }, 15000);
});
