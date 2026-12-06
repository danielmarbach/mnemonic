import { describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, stat } from "fs/promises";
import os from "os";
import path from "path";

import {
  callLocalMcpResponse,
  createPersistentMcpSession,
  execFileAsync,
  extractRememberedId,
  initTestRepo,
  initTestVaultRepo,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";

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
      expect((await gitSubjects(repoDir))[0]).toMatch(/^prune: removed \d+ superseded note\(s\)$/);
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

    describe("when the vault being cleaned belongs to a different project than the call's cwd", () => {
      async function setUpTwoProjectsInOneSession(policies: {
        repoA: "allow" | undefined;
        repoB: "allow" | undefined;
      }) {
        const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
        const repoA = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-a-"));
        const repoB = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-project-b-"));
        tempDirs.push(vaultDir, repoA, repoB);
        await initTestVaultRepo(vaultDir);
        await initTestRepo(repoA, "main");
        await initTestRepo(repoB, "main");

        const embeddingServer = await startFakeEmbeddingServer();
        const session = await createPersistentMcpSession(vaultDir, {
          ollamaUrl: embeddingServer.url,
          disableGit: false,
        });

        const remember = async (title: string, cwd: string, scope: "project" | "global") => {
          const response = await session.callTool("remember", {
            title,
            content: `${title} body for cross-project cleanup.`,
            tags: ["integration", "protected-branch"],
            summary: `Create ${title}`,
            scope,
            cwd,
            allowProtectedBranch: true,
          });
          return extractRememberedId(response.text);
        };
        const relate = async (fromId: string, toId: string, type: string, cwd: string) => {
          const response = await session.callTool("relate", {
            fromId,
            toId,
            type,
            bidirectional: false,
            cwd,
            allowProtectedBranch: true,
          });
          expect(response.text).not.toContain("Git failure");
        };

        const globalIds = [
          await remember("Cross project cleanup global one", repoA, "global"),
          await remember("Cross project cleanup global two", repoA, "global"),
        ];
        const repoBNoteId = await remember("Cross project cleanup note in B", repoB, "project");
        for (const globalId of globalIds) {
          await relate(repoBNoteId, globalId, "related-to", repoB);
        }
        expect(await gitStatus(repoB)).toBe("");

        for (const [cwd, behavior] of [
          [repoA, policies.repoA],
          [repoB, policies.repoB],
        ] as const) {
          if (behavior) {
            const setPolicy = await session.callTool("set_project_memory_policy", {
              cwd,
              protectedBranchBehavior: behavior,
            });
            expect(setPolicy.text).toContain(`protectedBranchBehavior=${behavior}`);
          }
        }

        return { vaultDir, repoA, repoB, session, embeddingServer, globalIds, repoBNoteId, relate };
      }

      type TwoProjects = Awaited<ReturnType<typeof setUpTwoProjectsInOneSession>>;

      async function snapshotUntouched(setup: TwoProjects) {
        const files = [
          path.join(setup.repoB, ".mnemonic", "notes", `${setup.repoBNoteId}.md`),
          ...setup.globalIds.map((id) => path.join(setup.vaultDir, "notes", `${id}.md`)),
        ];
        const contents = await Promise.all(files.map((file) => readFile(file, "utf-8")));
        const notes = (await readdir(path.join(setup.vaultDir, "notes"))).sort();
        return async () => {
          expect(await Promise.all(files.map((file) => readFile(file, "utf-8")))).toEqual(contents);
          expect((await readdir(path.join(setup.vaultDir, "notes"))).sort()).toEqual(notes);
          expect(await gitStatus(setup.repoA)).toBe("");
          expect(await gitStatus(setup.repoB)).toBe("");
          expect(await gitStatus(setup.vaultDir, "notes")).toBe("");
        };
      }

      async function expectCleanedAndCommitted(setup: TwoProjects, removedIds: string[]) {
        const repoBNote = await readFile(
          path.join(setup.repoB, ".mnemonic", "notes", `${setup.repoBNoteId}.md`),
          "utf-8",
        );
        for (const id of removedIds) {
          expect(repoBNote).not.toContain(id);
        }
        expect(await gitStatus(setup.repoA)).toBe("");
        expect(await gitStatus(setup.repoB)).toBe("");
        expect(await gitStatus(setup.vaultDir, "notes")).toBe("");
        expect((await gitSubjects(setup.repoB))[0]).toMatch(/^(consolidate|prune)/);
      }

      const deleteModeMerge = (setup: TwoProjects) =>
        setup.session.callTool("consolidate", {
          cwd: setup.repoA,
          strategy: "execute-merge",
          mode: "delete",
          mergePlan: {
            sourceIds: setup.globalIds,
            targetTitle: "Cross project cleanup merge target",
          },
        });

      const supersedeFirstGlobalNote = async (setup: TwoProjects) => {
        const [newerId, olderId] = setup.globalIds;
        if (newerId === undefined || olderId === undefined) {
          throw new Error("expected two global note ids");
        }
        await setup.relate(newerId, olderId, "supersedes", setup.repoA);
      };

      const pruneSuperseded = (setup: TwoProjects) =>
        setup.session.callTool("consolidate", {
          cwd: setup.repoA,
          strategy: "prune-superseded",
          mode: "delete",
        });

      it("execute-merge in delete mode asks for consent when the other project's policy asks, even if the cwd project allows", async () => {
        const setup = await setUpTwoProjectsInOneSession({ repoA: "allow", repoB: undefined });
        try {
          const expectUntouched = await snapshotUntouched(setup);

          const blocked = await deleteModeMerge(setup);

          expect(blocked.text).toContain("Protected branch check");
          expect(blocked.text).toContain("`consolidate`");
          await expectUntouched();
        } finally {
          await setup.session.close();
          await setup.embeddingServer.close();
        }
      }, 120000);

      it("execute-merge in delete mode commits the other project's cleanup under that project's allow policy when the cwd project has none", async () => {
        const setup = await setUpTwoProjectsInOneSession({ repoA: undefined, repoB: "allow" });
        try {
          const merged = await deleteModeMerge(setup);

          expect(merged.text).toContain("Consolidated 2 notes");
          expect(merged.text).not.toContain("Git failure");
          await expectCleanedAndCommitted(setup, setup.globalIds);
        } finally {
          await setup.session.close();
          await setup.embeddingServer.close();
        }
      }, 120000);

      it("prune-superseded asks for consent when the other project's policy asks, even if the cwd project allows", async () => {
        const setup = await setUpTwoProjectsInOneSession({ repoA: "allow", repoB: undefined });
        try {
          await supersedeFirstGlobalNote(setup);
          const expectUntouched = await snapshotUntouched(setup);

          const blocked = await pruneSuperseded(setup);

          expect(blocked.text).toContain("Protected branch check");
          expect(blocked.text).toContain("`consolidate`");
          await expectUntouched();
        } finally {
          await setup.session.close();
          await setup.embeddingServer.close();
        }
      }, 120000);

      it("prune-superseded commits the other project's cleanup under that project's allow policy when the cwd project has none", async () => {
        const setup = await setUpTwoProjectsInOneSession({ repoA: undefined, repoB: "allow" });
        try {
          await supersedeFirstGlobalNote(setup);
          const pruned = await pruneSuperseded(setup);

          expect(pruned.text).toContain("Pruned 1 note(s)");
          expect(pruned.text).not.toContain("Git failure");
          const remaining = await readdir(path.join(setup.vaultDir, "notes"));
          const prunedIds = setup.globalIds.filter((id) => !remaining.includes(`${id}.md`));
          expect(prunedIds).toHaveLength(1);
          await expectCleanedAndCommitted(setup, prunedIds);
        } finally {
          await setup.session.close();
          await setup.embeddingServer.close();
        }
      }, 120000);
    });
  });
});
