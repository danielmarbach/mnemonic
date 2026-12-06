import { describe, expect, it } from "vitest";
import http from "http";
import { mkdtemp, readFile, writeFile } from "fs/promises";
import os from "os";
import path from "path";

import matter from "gray-matter";
import { z } from "zod";

import {
  createPersistentMcpSession,
  execFileAsync,
  extractRememberedId,
  initTestRepo,
  initTestVaultRepo,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";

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

describe("concurrent mutating tool calls on one server session", () => {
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

async function startGatedEmbeddingServer() {
  let gated = false;
  const heldResponses: http.ServerResponse[] = [];
  const heldRequestWaiters: Array<() => void> = [];
  const respond = (res: http.ServerResponse) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }));
  };
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/api/embed") {
      res.writeHead(404).end();
      return;
    }
    if (!gated) {
      respond(res);
      return;
    }
    heldResponses.push(res);
    for (const wake of heldRequestWaiters.splice(0)) wake();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not determine gated embedding server address");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    hold: () => {
      gated = true;
    },
    heldRequestArrived: async () => {
      if (heldResponses.length > 0) return;
      await new Promise<void>((resolve) => heldRequestWaiters.push(resolve));
    },
    release: () => {
      gated = false;
      for (const res of heldResponses.splice(0)) respond(res);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("sync and branch auto-sync run inside the mutation queue", () => {
  async function git(cwd: string, ...args: string[]): Promise<string> {
    return (await execFileAsync("git", args, { cwd })).stdout.trim();
  }

  async function startRemoteBackedVaultSession(embeddingUrl: string) {
    const root = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-queue-sync-"));
    tempDirs.push(root);
    const remoteDir = path.join(root, "remote.git");
    const vaultDir = path.join(root, "vault");
    const writerDir = path.join(root, "writer");
    await execFileAsync("git", ["init", "--bare", "--initial-branch=main", remoteDir]);
    await execFileAsync("git", ["init", "--initial-branch=main", vaultDir]);
    await initTestVaultRepo(vaultDir);
    await git(vaultDir, "commit", "--allow-empty", "-m", "init");
    await git(vaultDir, "remote", "add", "origin", remoteDir);
    await git(vaultDir, "push", "-u", "origin", "main");
    await execFileAsync("git", ["clone", remoteDir, writerDir]);
    await git(writerDir, "config", "user.name", "Test User");
    await git(writerDir, "config", "user.email", "test@example.com");
    await git(writerDir, "config", "commit.gpgsign", "false");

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
    const pushRemoteBodyChange = async (id: string, newBody: string) => {
      await git(writerDir, "pull", "--rebase");
      const notePath = path.join(writerDir, "notes", `${id}.md`);
      const parsed = matter(await readFile(notePath, "utf-8"));
      await writeFile(notePath, matter.stringify(newBody, parsed.data), "utf-8");
      await git(writerDir, "commit", "-am", `remote edit of ${id}`);
      await git(writerDir, "push");
    };
    return { remoteDir, vaultDir, session, remember, pushRemoteBodyChange };
  }

  it("keeps a remote body change and a concurrent local tag update on the same note", async () => {
    const embeddingServer = await startFakeEmbeddingServer();
    const { vaultDir, session, remember, pushRemoteBodyChange } =
      await startRemoteBackedVaultSession(embeddingServer.url);

    try {
      for (let round = 1; round <= 6; round++) {
        const noteId = await remember(`Note edited remotely round ${round}`);
        await pushRemoteBodyChange(noteId, `Remote body of round ${round}.`);

        const [updateResult, syncResult] = await Promise.all([
          session.callTool("update", { id: noteId, tags: ["edited", `round-${round}`] }),
          session.callTool("sync", {}),
        ]);

        expect(updateResult.text).toContain("Updated memory");
        expect(syncResult.text).not.toContain("✗");
        const note = await readNoteFile(vaultDir, noteId);
        expect(note.body).toContain(`Remote body of round ${round}.`);
        expect(note.tags).toEqual(["edited", `round-${round}`]);
        expect(await git(vaultDir, "status", "--porcelain", "--", "notes")).toBe("");
      }
    } finally {
      await session.close();
      await embeddingServer.close();
    }
  }, 120000);

  it("does not start the sync git phase while a queued mutation is still running", async () => {
    const embeddingServer = await startGatedEmbeddingServer();
    const { remoteDir, vaultDir, session, remember, pushRemoteBodyChange } =
      await startRemoteBackedVaultSession(embeddingServer.url);

    try {
      const existingId = await remember("Note edited remotely");
      await pushRemoteBodyChange(existingId, "Remote body.");
      const trackingRefBefore = await git(vaultDir, "rev-parse", "origin/main");

      embeddingServer.hold();
      const rememberPending = remember("Note being remembered");
      await embeddingServer.heldRequestArrived();

      let syncSettled = false;
      const syncPending = session.callTool("sync", {}).finally(() => {
        syncSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 750));

      expect(syncSettled).toBe(false);
      expect(await git(vaultDir, "rev-parse", "origin/main")).toBe(trackingRefBefore);

      embeddingServer.release();
      const rememberedId = await rememberPending;
      const syncResult = await syncPending;

      expect(syncResult.text).not.toContain("✗");
      expect((await readNoteFile(vaultDir, existingId)).body).toContain("Remote body.");
      expect((await readNoteFile(vaultDir, rememberedId)).body).toContain(
        "Note being remembered body.",
      );
      expect(await git(vaultDir, "status", "--porcelain", "--", "notes")).toBe("");
      expect(await git(vaultDir, "rev-parse", "HEAD")).toBe(
        await git(remoteDir, "rev-parse", "main"),
      );
    } finally {
      embeddingServer.release();
      await session.close();
      await embeddingServer.close();
    }
  }, 60000);

  describe("branch change auto-sync", () => {
    async function startSessionInProjectRepo() {
      const embeddingServer = await startGatedEmbeddingServer();
      const vault = await startRemoteBackedVaultSession(embeddingServer.url);
      const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-queue-repo-"));
      tempDirs.push(repoDir);
      await initTestRepo(repoDir);
      // The first call on a cwd only records its branch.
      await vault.session.callTool("list", { cwd: repoDir });
      return { embeddingServer, repoDir, ...vault };
    }

    it("lets a read tool on an unchanged branch finish while a queued mutation is running", async () => {
      const { embeddingServer, repoDir, session, remember } = await startSessionInProjectRepo();

      try {
        embeddingServer.hold();
        const rememberPending = remember("Slow note");
        await embeddingServer.heldRequestArrived();

        const listResult = await session.callTool("list", { cwd: repoDir });

        expect(listResult.text).toContain("memories");
        embeddingServer.release();
        await rememberPending;
      } finally {
        embeddingServer.release();
        await session.close();
        await embeddingServer.close();
      }
    }, 60000);

    it("makes a read tool wait for a running mutation before syncing after a branch change", async () => {
      const { embeddingServer, repoDir, vaultDir, session, remember, pushRemoteBodyChange } =
        await startSessionInProjectRepo();

      try {
        const existingId = await remember("Note edited remotely");
        await pushRemoteBodyChange(existingId, "Remote body.");
        const trackingRefBefore = await git(vaultDir, "rev-parse", "origin/main");

        embeddingServer.hold();
        const rememberPending = remember("Note being remembered");
        await embeddingServer.heldRequestArrived();
        await git(repoDir, "checkout", "-b", "feature/other");

        let listSettled = false;
        const listPending = session.callTool("list", { cwd: repoDir }).finally(() => {
          listSettled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 750));

        expect(listSettled).toBe(false);
        expect(await git(vaultDir, "rev-parse", "origin/main")).toBe(trackingRefBefore);

        embeddingServer.release();
        await rememberPending;
        await listPending;

        expect((await readNoteFile(vaultDir, existingId)).body).toContain("Remote body.");
        expect(await git(vaultDir, "status", "--porcelain", "--", "notes")).toBe("");
      } finally {
        embeddingServer.release();
        await session.close();
        await embeddingServer.close();
      }
    }, 60000);

    it("completes a queued mutation whose branch auto-sync runs inside the queue", async () => {
      const { embeddingServer, repoDir, vaultDir, session, remember, pushRemoteBodyChange } =
        await startSessionInProjectRepo();

      try {
        const noteId = await remember("Note edited remotely");
        await pushRemoteBodyChange(noteId, "Remote body.");
        await git(repoDir, "checkout", "-b", "feature/other");

        const updateResult = await session.callTool("update", {
          id: noteId,
          tags: ["edited"],
          cwd: repoDir,
        });

        expect(updateResult.text).toContain("Updated memory");
        const note = await readNoteFile(vaultDir, noteId);
        expect(note.body).toContain("Remote body.");
        expect(note.tags).toEqual(["edited"]);
      } finally {
        await session.close();
        await embeddingServer.close();
      }
    }, 60000);
  });
});
