import { afterAll, describe, expect, it } from "vitest";
import os from "os";
import path from "path";
import { mkdtemp } from "fs/promises";

import {
  createPersistentMcpSession,
  extractRememberedId,
  initTestRepo,
  initTestVaultRepo,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";

afterAll(async () => {
  // Cleanup via tempDirs in mcp helpers
});

describe("auto relationships from session context", () => {
  it("relates a new memory to a recently inspected durable note it explicitly mentions", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-auto-relate-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-auto-relate-project-"));
    tempDirs.push(vaultDir, repoDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await initTestVaultRepo(vaultDir);
      await initTestRepo(repoDir);

      const session = await createPersistentMcpSession(vaultDir, {
        ollamaUrl: embeddingServer.url,
        disableGit: true,
      });
      try {
        const architectureId = extractRememberedId(
          (
            await session.callTool("remember", {
              title: "Architecture anchor",
              content: "Canonical architecture guidance for the project.",
              tags: ["architecture", "design"],
              lifecycle: "permanent",
              scope: "project",
              cwd: repoDir,
              summary: "Create architecture anchor",
            })
          ).text,
        );

        await session.callTool("get", {
          ids: [architectureId],
          cwd: repoDir,
          includeRelationships: true,
        });

        const resultId = extractRememberedId(
          (
            await session.callTool("remember", {
              title: "Investigation results",
              content:
                "Follow-up on Architecture anchor. This result validates the earlier design and captures what changed.",
              tags: ["investigation", "results"],
              lifecycle: "permanent",
              scope: "project",
              cwd: repoDir,
              summary: "Capture investigation results",
            })
          ).text,
        );

        const result = await session.callTool("get", {
          ids: [resultId],
          cwd: repoDir,
          includeRelationships: false,
        });

        const notes = (result.structuredContent?.notes ?? []) as Array<{
          relatedTo?: Array<{ id: string; type: string }>;
        }>;
        const relatedTo = notes[0]?.relatedTo ?? [];
        expect(relatedTo).toContainEqual({ id: architectureId, type: "related-to" });
      } finally {
        await session.close();
      }
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("preserves inspected context across unrelated mutations in the same session", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-auto-relate-preserve-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-auto-relate-preserve-project-"));
    tempDirs.push(vaultDir, repoDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await initTestVaultRepo(vaultDir);
      await initTestRepo(repoDir);

      const session = await createPersistentMcpSession(vaultDir, {
        ollamaUrl: embeddingServer.url,
        disableGit: true,
      });
      try {
        const architectureId = extractRememberedId(
          (
            await session.callTool("remember", {
              title: "Architecture anchor",
              content: "Canonical architecture guidance for the project.",
              tags: ["architecture", "design"],
              lifecycle: "permanent",
              scope: "project",
              cwd: repoDir,
              summary: "Create architecture anchor",
            })
          ).text,
        );

        await session.callTool("get", {
          ids: [architectureId],
          cwd: repoDir,
          includeRelationships: true,
        });

        await session.callTool("remember", {
          title: "Temporary checkpoint",
          content: "Short-lived working state.",
          tags: ["checkpoint"],
          lifecycle: "temporary",
          scope: "project",
          cwd: repoDir,
          summary: "Create temporary checkpoint",
        });

        const resultId = extractRememberedId(
          (
            await session.callTool("remember", {
              title: "Investigation results after checkpoint",
              content:
                "Follow-up on Architecture anchor. This result still builds on the earlier design.",
              tags: ["investigation", "results"],
              lifecycle: "permanent",
              scope: "project",
              cwd: repoDir,
              summary: "Capture investigation results after checkpoint",
            })
          ).text,
        );

        const result = await session.callTool("get", {
          ids: [resultId],
          cwd: repoDir,
          includeRelationships: false,
        });

        const notes = (result.structuredContent?.notes ?? []) as Array<{
          relatedTo?: Array<{ id: string; type: string }>;
        }>;
        const relatedTo = notes[0]?.relatedTo ?? [];
        expect(relatedTo).toContainEqual({ id: architectureId, type: "related-to" });
      } finally {
        await session.close();
      }
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("does not auto-relate a new memory to a note that was forgotten after being inspected", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-auto-relate-forget-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-auto-relate-forget-project-"));
    tempDirs.push(vaultDir, repoDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await initTestVaultRepo(vaultDir);
      await initTestRepo(repoDir);

      const session = await createPersistentMcpSession(vaultDir, {
        ollamaUrl: embeddingServer.url,
        disableGit: true,
      });
      try {
        const forgottenId = extractRememberedId(
          (
            await session.callTool("remember", {
              title: "Kafka retry policy",
              content: "Kafka consumers retry failed messages with exponential backoff.",
              tags: ["kafka", "retry"],
              lifecycle: "permanent",
              scope: "project",
              cwd: repoDir,
              summary: "Create Kafka retry policy",
            })
          ).text,
        );

        await session.callTool("get", { ids: [forgottenId], cwd: repoDir });
        await session.callTool("forget", { id: forgottenId, cwd: repoDir });

        const followUpId = extractRememberedId(
          (
            await session.callTool("remember", {
              title: "Kafka retry policy follow up",
              content: "Follow-up on Kafka retry policy and its exponential backoff.",
              tags: ["kafka", "retry"],
              lifecycle: "permanent",
              scope: "project",
              cwd: repoDir,
              summary: "Create Kafka retry policy follow up",
            })
          ).text,
        );

        const result = await session.callTool("get", {
          ids: [followUpId],
          cwd: repoDir,
          includeRelationships: false,
        });
        const notes = (result.structuredContent?.notes ?? []) as Array<{
          relatedTo?: Array<{ id: string; type: string }>;
        }>;
        expect(notes[0]?.relatedTo ?? []).not.toContainEqual(
          expect.objectContaining({ id: forgottenId }),
        );
      } finally {
        await session.close();
      }
    } finally {
      await embeddingServer.close();
    }
  }, 20000);

  it("does not auto-relate a new memory using a stale copy of an inspected note that was later updated", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-auto-relate-update-vault-"));
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-auto-relate-update-project-"));
    tempDirs.push(vaultDir, repoDir);
    const embeddingServer = await startFakeEmbeddingServer();

    try {
      await initTestVaultRepo(vaultDir);
      await initTestRepo(repoDir);

      const session = await createPersistentMcpSession(vaultDir, {
        ollamaUrl: embeddingServer.url,
        disableGit: true,
      });
      try {
        const inspectedId = extractRememberedId(
          (
            await session.callTool("remember", {
              title: "Kafka retry policy",
              content: "Kafka consumers retry failed messages with exponential backoff.",
              tags: ["kafka", "retry"],
              lifecycle: "permanent",
              scope: "project",
              cwd: repoDir,
              summary: "Create Kafka retry policy",
            })
          ).text,
        );

        await session.callTool("get", { ids: [inspectedId], cwd: repoDir });
        await session.callTool("update", {
          id: inspectedId,
          title: "Quarterly budget review",
          content: "Finance planning notes for the next quarter.",
          tags: ["finance"],
          cwd: repoDir,
        });

        const followUpId = extractRememberedId(
          (
            await session.callTool("remember", {
              title: "Kafka retry policy follow up",
              content: "Follow-up on Kafka retry policy and its exponential backoff.",
              tags: ["kafka", "retry"],
              lifecycle: "permanent",
              scope: "project",
              cwd: repoDir,
              summary: "Create Kafka retry policy follow up",
            })
          ).text,
        );

        const result = await session.callTool("get", {
          ids: [followUpId],
          cwd: repoDir,
          includeRelationships: false,
        });
        const notes = (result.structuredContent?.notes ?? []) as Array<{
          relatedTo?: Array<{ id: string; type: string }>;
        }>;
        expect(notes[0]?.relatedTo ?? []).not.toContainEqual(
          expect.objectContaining({ id: inspectedId }),
        );
      } finally {
        await session.close();
      }
    } finally {
      await embeddingServer.close();
    }
  }, 20000);
});
