import { describe, expect, it } from "vitest";
import { mkdtemp, readFile } from "fs/promises";
import os from "os";
import path from "path";

import matter from "gray-matter";
import { z } from "zod";

import {
  createPersistentMcpSession,
  execFileAsync,
  extractRememberedId,
  initTestVaultRepo,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";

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
