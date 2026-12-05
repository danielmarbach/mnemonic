import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, stat } from "fs/promises";
import os from "os";
import path from "path";

import {
  callLocalMcpResponse,
  extractRememberedId,
  initTestRepo,
  initTestVaultRepo,
  startFakeEmbeddingServer,
  tempDirs,
} from "./helpers/mcp.js";
import { PolicyResultSchema } from "../src/structured-content.js";

type SavedPolicy = Record<string, unknown> | undefined;

async function readSavedPolicies(vaultDir: string): Promise<Record<string, SavedPolicy>> {
  const raw = JSON.parse(await readFile(path.join(vaultDir, "config.json"), "utf-8")) as {
    projectMemoryPolicies?: Record<string, SavedPolicy>;
  };
  return raw.projectMemoryPolicies ?? {};
}

async function setup(branch?: string): Promise<{
  vaultDir: string;
  repoDir: string;
  call: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<{ text: string; structuredContent?: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-policy-vault-"));
  const repoDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-policy-repo-"));
  tempDirs.push(vaultDir, repoDir);
  await initTestVaultRepo(vaultDir);
  await initTestRepo(repoDir, branch);
  const embeddingServer = await startFakeEmbeddingServer();
  return {
    vaultDir,
    repoDir,
    call: (tool, args) =>
      callLocalMcpResponse(vaultDir, tool, args, {
        ollamaUrl: embeddingServer.url,
        disableGit: false,
      }),
    close: () => embeddingServer.close(),
  };
}

function rememberArgs(repoDir: string, title: string, scope?: "project" | "global") {
  return {
    title,
    content: `${title} body.`,
    tags: ["integration", "policy"],
    summary: title,
    cwd: repoDir,
    ...(scope ? { scope } : {}),
  };
}

// Each callLocalMcpResponse spawns a fresh server, so every call reloads config.json from disk.
describe("set_project_memory_policy independent fields (#417)", () => {
  it("does not save a default scope when only branch patterns are set", async () => {
    const { vaultDir, repoDir, call, close } = await setup();
    try {
      const setResponse = await call("set_project_memory_policy", {
        cwd: repoDir,
        protectedBranchPatterns: ["release/*"],
      });
      expect(setResponse.text).toContain("defaultScope=unset");
      const setResult = PolicyResultSchema.parse(setResponse.structuredContent);
      expect(setResult.defaultScope).toBeUndefined();
      expect(setResult.protectedBranchPatterns).toEqual(["release/*"]);

      const [saved] = Object.values(await readSavedPolicies(vaultDir));
      expect(saved).toBeDefined();
      expect(saved).not.toHaveProperty("defaultScope");

      const globalWrite = await call(
        "remember",
        rememberArgs(repoDir, "Global after pattern", "global"),
      );
      expect(globalWrite.text).not.toContain("contradicts");
      const globalId = extractRememberedId(globalWrite.text);
      await expect(stat(path.join(vaultDir, "notes", `${globalId}.md`))).resolves.toBeDefined();

      const projectWrite = await call(
        "remember",
        rememberArgs(repoDir, "Project after pattern", "project"),
      );
      const projectId = extractRememberedId(projectWrite.text);
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${projectId}.md`)),
      ).resolves.toBeDefined();
    } finally {
      await close();
    }
  }, 30000);

  it("keeps asking on an unadopted project when only branch patterns are saved", async () => {
    const { repoDir, call, close } = await setup();
    try {
      await call("set_project_memory_policy", {
        cwd: repoDir,
        protectedBranchPatterns: ["release/*"],
      });

      const policy = await call("get_project_memory_policy", { cwd: repoDir });
      expect(policy.text).toContain("effective: writeScope=ask");
      expect(PolicyResultSchema.parse(policy.structuredContent).effective?.writeScope).toBe("ask");

      const response = await call("remember", rememberArgs(repoDir, "No scope yet"));
      expect(response.text).toContain("hasn't adopted mnemonic yet");
      await expect(readdir(path.join(repoDir, ".mnemonic"))).rejects.toThrow();
    } finally {
      await close();
    }
  }, 30000);

  it("clears a saved scope while keeping other fields across restarts", async () => {
    const { vaultDir, repoDir, call, close } = await setup();
    try {
      await call("set_project_memory_policy", {
        cwd: repoDir,
        defaultScope: "global",
        protectedBranchPatterns: ["release/*"],
      });

      const cleared = await call("set_project_memory_policy", {
        cwd: repoDir,
        clear: ["defaultScope"],
      });
      expect(cleared.text).toContain("cleared: defaultScope");
      const clearedResult = PolicyResultSchema.parse(cleared.structuredContent);
      expect(clearedResult.defaultScope).toBeUndefined();
      expect(clearedResult.protectedBranchPatterns).toEqual(["release/*"]);

      const projectWrite = await call(
        "remember",
        rememberArgs(repoDir, "Project after clear", "project"),
      );
      expect(projectWrite.text).not.toContain("contradicts");
      const projectId = extractRememberedId(projectWrite.text);
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${projectId}.md`)),
      ).resolves.toBeDefined();

      const globalWrite = await call(
        "remember",
        rememberArgs(repoDir, "Global after clear", "global"),
      );
      expect(globalWrite.text).not.toContain("contradicts");
      const globalId = extractRememberedId(globalWrite.text);
      await expect(stat(path.join(vaultDir, "notes", `${globalId}.md`))).resolves.toBeDefined();

      await call("set_project_memory_policy", {
        cwd: repoDir,
        protectedBranchPatterns: ["release/*", "hotfix/*"],
      });
      const reloaded = await call("get_project_memory_policy", { cwd: repoDir });
      const reloadedResult = PolicyResultSchema.parse(reloaded.structuredContent);
      expect(reloadedResult.defaultScope).toBeUndefined();
      expect(reloadedResult.protectedBranchPatterns).toEqual(["release/*", "hotfix/*"]);
      expect(reloaded.text).toContain("defaultScope=unset");

      const [saved] = Object.values(await readSavedPolicies(vaultDir));
      expect(saved).not.toHaveProperty("defaultScope");
    } finally {
      await close();
    }
  }, 45000);

  it("removes the saved policy when every field is cleared", async () => {
    const { vaultDir, repoDir, call, close } = await setup();
    try {
      await call("set_project_memory_policy", { cwd: repoDir, defaultScope: "global" });
      const response = await call("set_project_memory_policy", {
        cwd: repoDir,
        clear: ["defaultScope"],
      });
      expect(response.text).toContain("no saved fields remain");
      expect(await readSavedPolicies(vaultDir)).toEqual({});

      const policy = await call("get_project_memory_policy", { cwd: repoDir });
      expect(policy.text).toContain("No project memory policy set");
      expect(policy.text).toContain("effective: writeScope=ask");
    } finally {
      await close();
    }
  }, 30000);

  it("rejects setting and clearing the same field in one call", async () => {
    const { vaultDir, repoDir, call, close } = await setup();
    try {
      const response = await call("set_project_memory_policy", {
        cwd: repoDir,
        defaultScope: "project",
        clear: ["defaultScope"],
      });
      expect(response.text).toContain("Cannot set and clear the same policy field");
      expect(await readSavedPolicies(vaultDir).catch(() => ({}))).toEqual({});
    } finally {
      await close();
    }
  }, 15000);

  it("restores ask when a saved behavior is cleared but patterns stay", async () => {
    const { repoDir, call, close } = await setup("release/1.0");
    try {
      await call("set_project_memory_policy", {
        cwd: repoDir,
        protectedBranchPatterns: ["release/*"],
        protectedBranchBehavior: "block",
      });
      const blocked = await call(
        "remember",
        rememberArgs(repoDir, "Blocked on release", "project"),
      );
      expect(blocked.text).toContain('Policy is set to `protectedBranchBehavior: "block"`');

      await call("set_project_memory_policy", {
        cwd: repoDir,
        clear: ["protectedBranchBehavior"],
      });
      const policy = await call("get_project_memory_policy", { cwd: repoDir });
      const result = PolicyResultSchema.parse(policy.structuredContent);
      expect(result.protectedBranchBehavior).toBeUndefined();
      expect(result.protectedBranchPatterns).toEqual(["release/*"]);
      expect(result.effective?.protectedBranchBehavior).toBe("ask");

      const asked = await call("remember", rememberArgs(repoDir, "Asked on release", "project"));
      expect(asked.text).toContain("Protected branch check");
    } finally {
      await close();
    }
  }, 30000);

  it("falls back to legacy allow when patterns are cleared from a scope-only policy", async () => {
    const { repoDir, call, close } = await setup("release/1.0");
    try {
      await call("set_project_memory_policy", {
        cwd: repoDir,
        defaultScope: "project",
        protectedBranchPatterns: ["release/*"],
      });
      const asked = await call("remember", rememberArgs(repoDir, "Asked with patterns"));
      expect(asked.text).toContain("Protected branch check");

      await call("set_project_memory_policy", {
        cwd: repoDir,
        clear: ["protectedBranchPatterns"],
      });
      const policy = await call("get_project_memory_policy", { cwd: repoDir });
      const result = PolicyResultSchema.parse(policy.structuredContent);
      expect(result.defaultScope).toBe("project");
      expect(result.protectedBranchPatterns).toBeUndefined();
      expect(result.effective).toMatchObject({
        protectedBranchBehavior: "allow",
        protectedBranchPatterns: ["main", "master", "release*"],
      });

      const allowed = await call("remember", rememberArgs(repoDir, "Allowed after clear"));
      expect(allowed.text).not.toContain("Protected branch check");
      const noteId = extractRememberedId(allowed.text);
      await expect(
        stat(path.join(repoDir, ".mnemonic", "notes", `${noteId}.md`)),
      ).resolves.toBeDefined();
    } finally {
      await close();
    }
  }, 30000);

  it("reads policy without creating project vault directories", async () => {
    const { repoDir, call, close } = await setup();
    try {
      await mkdir(path.join(repoDir, ".mnemonic", "notes"), { recursive: true });

      const policy = await call("get_project_memory_policy", { cwd: repoDir });
      expect(PolicyResultSchema.parse(policy.structuredContent).effective?.writeScope).toBe(
        "project",
      );
      await call("set_project_memory_policy", { cwd: repoDir, consolidationMode: "delete" });

      expect((await readdir(path.join(repoDir, ".mnemonic"))).sort()).toEqual(["notes"]);
    } finally {
      await close();
    }
  }, 30000);

  it("reports effective protected-branch values separately from saved ones", async () => {
    const { repoDir, call, close } = await setup();
    try {
      await call("set_project_memory_policy", {
        cwd: repoDir,
        protectedBranchPatterns: ["release/*"],
      });
      const policy = await call("get_project_memory_policy", { cwd: repoDir });
      const result = PolicyResultSchema.parse(policy.structuredContent);
      expect(result.protectedBranchBehavior).toBeUndefined();
      expect(result.effective).toEqual({
        writeScope: "ask",
        consolidationMode: "supersedes",
        protectedBranchBehavior: "ask",
        protectedBranchPatterns: ["release/*"],
      });
      expect(policy.text).toContain(
        "effective: writeScope=ask, consolidationMode=supersedes, protectedBranchBehavior=ask, protectedBranchPatterns=release/*",
      );
    } finally {
      await close();
    }
  }, 15000);
});
