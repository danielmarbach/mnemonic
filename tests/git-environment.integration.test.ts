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
  it.each([
    {
      mode: "default filtering",
      allowlist: "",
      expected: "Test User|test@example.com|Test User|test@example.com",
    },
    {
      mode: "an explicit allowlist",
      allowlist: "GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, , GIT_COMMITTER_NAME,GIT_COMMITTER_EMAIL",
      expected: "CI Author|author@example.invalid|CI Committer|committer@example.invalid",
    },
  ])(
    "commits a note with $mode",
    async ({ allowlist, expected }) => {
      const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-git-environment-"));
      tempDirs.push(vaultDir);
      await initTestVaultRepo(vaultDir);
      const embeddingServer = await startFakeEmbeddingServer();
      const unlistedAuthorDate = "2000-01-01T00:00:00+00:00";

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
              MNEMONIC_GIT_ENV_ALLOWLIST: allowlist,
              GIT_AUTHOR_NAME: "CI Author",
              GIT_AUTHOR_EMAIL: "author@example.invalid",
              GIT_COMMITTER_NAME: "CI Committer",
              GIT_COMMITTER_EMAIL: "committer@example.invalid",
              GIT_AUTHOR_DATE: unlistedAuthorDate,
            },
          },
        );

        expect(response.structuredContent?.["persistence"]).toMatchObject({
          durability: "committed",
        });
        const { stdout } = await execFileAsync(
          "git",
          ["log", "-1", "--format=%an|%ae|%cn|%ce%n%aI"],
          {
            cwd: vaultDir,
          },
        );
        const [identity, authorDate] = stdout.trim().split(/\r?\n/);
        expect(identity).toBe(expected);
        expect(authorDate).not.toBe(unlistedAuthorDate);
      } finally {
        await embeddingServer.close();
      }
    },
    20000,
  );
});
