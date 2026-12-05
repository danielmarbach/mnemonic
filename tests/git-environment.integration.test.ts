import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  callLocalMcpResponse,
  execFileAsync,
  initTestVaultRepo,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";

describe("vault Git environment", () => {
  it("commits with the launcher's Git identity and ignores other Git variables", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-git-environment-"));
    const decoyDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-git-environment-decoy-"));
    tempDirs.push(vaultDir, decoyDir);
    await initTestVaultRepo(vaultDir);
    await initTestVaultRepo(decoyDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      const response = await callLocalMcpResponse(
        vaultDir,
        "remember",
        {
          title: "Git identity test",
          content: "Verify the identity of a commit created by Mnemonic.",
          tags: ["integration"],
          scope: "global",
        },
        {
          ollamaUrl: embeddingServer.url,
          disableGit: false,
          env: {
            EMBED_PROVIDER: "ollama",
            GIT_AUTHOR_NAME: "CI Author",
            GIT_AUTHOR_EMAIL: "author@example.invalid",
            GIT_AUTHOR_DATE: "2001-02-03T04:05:06+00:00",
            GIT_COMMITTER_NAME: "CI Committer",
            GIT_COMMITTER_EMAIL: "committer@example.invalid",
            GIT_COMMITTER_DATE: "2002-03-04T05:06:07+00:00",
            GIT_DIR: path.join(decoyDir, ".git"),
          },
        },
      );

      expect(response.structuredContent?.["persistence"]).toMatchObject({
        durability: "committed",
      });
      const { stdout } = await execFileAsync(
        "git",
        ["log", "-1", "--format=%an|%ae|%at|%cn|%ce|%ct"],
        { cwd: vaultDir },
      );
      expect(stdout.trim()).toBe(
        "CI Author|author@example.invalid|981173106|" +
          "CI Committer|committer@example.invalid|1015218367",
      );
    } finally {
      await embeddingServer.close();
    }
  }, 20000);
});
