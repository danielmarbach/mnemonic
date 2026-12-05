import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";

import { MnemonicConfigStore } from "../src/config.js";
import {
  branchMatchesProtectedPattern,
  explicitScopeConflictsWithPolicy,
  isProtectedBranch,
  resolveEffectivePolicy,
  resolveProtectedBranchBehavior,
  resolveProtectedBranchPatterns,
  resolveWriteScope,
} from "../src/project-memory-policy.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })),
  );
});

describe("resolveWriteScope", () => {
  it("prefers explicit scope over project policy", () => {
    expect(resolveWriteScope("global", "project", true, true)).toBe("global");
  });

  it("uses the project policy when scope is omitted", () => {
    expect(resolveWriteScope(undefined, "global", true, true)).toBe("global");
  });

  it("returns ask when the project policy requires explicit selection", () => {
    expect(resolveWriteScope(undefined, "ask", true, true)).toBe("ask");
  });

  it("falls back to project storage when project context and vault both exist", () => {
    expect(resolveWriteScope(undefined, undefined, true, true)).toBe("project");
  });

  it("falls back to global storage without project context", () => {
    expect(resolveWriteScope(undefined, undefined, false, false)).toBe("global");
  });

  it("returns ask when project context exists but vault does not (unadopted project)", () => {
    expect(resolveWriteScope(undefined, undefined, true, false)).toBe("ask");
  });

  it("explicit scope bypasses unadopted project check", () => {
    expect(resolveWriteScope("project", undefined, true, false)).toBe("project");
  });

  it("saved policy bypasses unadopted project check", () => {
    expect(resolveWriteScope(undefined, "global", true, false)).toBe("global");
  });
});

describe("explicitScopeConflictsWithPolicy", () => {
  it("returns false when no explicit scope is passed", () => {
    expect(explicitScopeConflictsWithPolicy(undefined, "global")).toBe(false);
    expect(explicitScopeConflictsWithPolicy(undefined, "ask")).toBe(false);
  });

  it("returns false when no policy is saved", () => {
    expect(explicitScopeConflictsWithPolicy("project", undefined)).toBe(false);
    expect(explicitScopeConflictsWithPolicy("global", undefined)).toBe(false);
  });

  it("returns false when the explicit scope matches the policy", () => {
    expect(explicitScopeConflictsWithPolicy("global", "global")).toBe(false);
    expect(explicitScopeConflictsWithPolicy("project", "project")).toBe(false);
  });

  it("returns true when the explicit scope differs from the policy", () => {
    expect(explicitScopeConflictsWithPolicy("project", "global")).toBe(true);
    expect(explicitScopeConflictsWithPolicy("global", "project")).toBe(true);
  });

  it("returns true for any explicit scope when the policy is ask", () => {
    expect(explicitScopeConflictsWithPolicy("project", "ask")).toBe(true);
    expect(explicitScopeConflictsWithPolicy("global", "ask")).toBe(true);
  });
});

describe("project memory policies in config", () => {
  it("persists and reloads project policies", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mnemonic-policy-"));
    tempDirs.push(dir);

    const store = new MnemonicConfigStore(dir);
    await store.setProjectPolicy({
      projectId: "project-1",
      projectName: "Project One",
      defaultScope: "ask",
      updatedAt: "2026-03-07T00:00:00.000Z",
    });

    const reloaded = new MnemonicConfigStore(dir);
    await expect(reloaded.getProjectPolicy("project-1")).resolves.toEqual({
      projectId: "project-1",
      projectName: "Project One",
      defaultScope: "ask",
      updatedAt: "2026-03-07T00:00:00.000Z",
    });
  });
});

describe("protected branch policy helpers", () => {
  it("uses default protected branch settings when policy fields are unset", () => {
    expect(resolveProtectedBranchBehavior(undefined)).toBe("ask");
    expect(resolveProtectedBranchPatterns(undefined)).toEqual(["main", "master", "release*"]);
  });

  it("defaults to allow for existing project policies without branch behavior", () => {
    expect(
      resolveProtectedBranchBehavior({
        projectId: "p1",
        defaultScope: "project",
        updatedAt: "2026-03-13T10:00:00.000Z",
      }),
    ).toBe("allow");
  });

  it("asks when protected patterns are saved without a behavior", () => {
    expect(
      resolveProtectedBranchBehavior({
        projectId: "p1",
        defaultScope: "project",
        protectedBranchPatterns: ["release/*"],
        updatedAt: "2026-03-13T10:00:00.000Z",
      }),
    ).toBe("ask");
  });

  it("asks when the policy saves neither a scope nor a behavior", () => {
    expect(
      resolveProtectedBranchBehavior({
        projectId: "p1",
        consolidationMode: "delete",
        updatedAt: "2026-03-13T10:00:00.000Z",
      }),
    ).toBe("ask");
  });

  it("prefers a saved behavior over every fallback", () => {
    expect(
      resolveProtectedBranchBehavior({
        projectId: "p1",
        protectedBranchPatterns: ["release/*"],
        protectedBranchBehavior: "block",
        updatedAt: "2026-03-13T10:00:00.000Z",
      }),
    ).toBe("block");
  });

  it("resolves effective values for an unadopted project without a saved scope", () => {
    expect(
      resolveEffectivePolicy(
        {
          projectId: "p1",
          protectedBranchPatterns: ["release/*"],
          updatedAt: "2026-03-13T10:00:00.000Z",
        },
        false,
      ),
    ).toEqual({
      writeScope: "ask",
      consolidationMode: "supersedes",
      protectedBranchBehavior: "ask",
      protectedBranchPatterns: ["release/*"],
    });
    expect(resolveEffectivePolicy(undefined, true).writeScope).toBe("project");
  });

  it("matches protected branch globs", () => {
    expect(branchMatchesProtectedPattern("main", "main")).toBe(true);
    expect(branchMatchesProtectedPattern("release-1.2", "release*")).toBe(true);
    expect(branchMatchesProtectedPattern("feature/foo", "release*")).toBe(false);
  });

  it("checks branch names against all protected patterns", () => {
    expect(isProtectedBranch("master", ["main", "master", "release*"])).toBe(true);
    expect(isProtectedBranch("release/2026.03", ["main", "master", "release*"])).toBe(true);
    expect(isProtectedBranch("feature/xyz", ["main", "master", "release*"])).toBe(false);
  });
});
