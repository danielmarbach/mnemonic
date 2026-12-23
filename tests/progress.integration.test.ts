import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";

import {
  createPersistentMcpSession,
  extractRememberedId,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";

describe("progress notifications", () => {
  it("reports sync and embedding backfill progress only for requests that carry a progress token", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-progress-vault-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();
    const notifications: Record<string, unknown>[] = [];
    const session = await createPersistentMcpSession(vaultDir, {
      ollamaUrl: embeddingServer.url,
      onProgress: (params) => notifications.push(params),
    });

    try {
      for (const title of ["Progress note one", "Progress note two"]) {
        await session.callTool("remember", {
          title,
          content: `${title} body for progress reporting.`,
          lifecycle: "permanent",
        });
      }

      await session.callTool("sync", { force: true });
      expect(notifications).toEqual([]);

      const result = await session.callMethod("tools/call", {
        name: "sync",
        arguments: { force: true },
        _meta: { progressToken: "sync-progress" },
      });
      expect(result.isError).not.toBe(true);

      expect(notifications.every((n) => n.progressToken === "sync-progress")).toBe(true);
      const progress = notifications.map((n) => n.progress as number);
      expect(progress).toEqual([...progress].sort((a, b) => a - b));
      expect(new Set(progress).size).toBe(progress.length);
      expect(notifications.map((n) => n.message)).toEqual(
        expect.arrayContaining([
          "Syncing main vault",
          "Embedding notes in main vault: 0/2",
          "Embedding notes in main vault: 2/2",
        ]),
      );
    } finally {
      await session.close();
      await embeddingServer.close();
    }
  }, 30000);

  it("reports recall's lazy embedding backfill when the request carries a progress token", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-progress-recall-"));
    tempDirs.push(vaultDir);
    const embeddingServer = await startFakeEmbeddingServer();
    const notifications: Record<string, unknown>[] = [];
    const session = await createPersistentMcpSession(vaultDir, {
      ollamaUrl: embeddingServer.url,
      onProgress: (params) => notifications.push(params),
    });

    try {
      const remembered = await session.callTool("remember", {
        title: "Progress recall backfill",
        content: "A note whose local embedding goes missing before recall.",
        lifecycle: "permanent",
      });
      const id = extractRememberedId(remembered.text);
      await rm(path.join(vaultDir, "embeddings", `${id}.json`));

      await session.callMethod("tools/call", {
        name: "recall",
        arguments: { query: "progress recall backfill" },
        _meta: { progressToken: "recall-progress" },
      });

      expect(notifications.every((n) => n.progressToken === "recall-progress")).toBe(true);
      expect(notifications.map((n) => n.message)).toEqual(
        expect.arrayContaining([
          "Embedding notes in main-vault: 0/1",
          "Embedding notes in main-vault: 1/1",
        ]),
      );
    } finally {
      await session.close();
      await embeddingServer.close();
    }
  }, 30000);
});
