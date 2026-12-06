import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommitResult, PushResult, SyncGitError } from "../src/git.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const add = vi.fn();
const status = vi.fn();
const commit = vi.fn();
const getRemotes = vi.fn();
const push = vi.fn();
const checkIsRepo = vi.fn();
const init = vi.fn();
const log = vi.fn();
const raw = vi.fn();
const fetch = vi.fn();
const pull = vi.fn();

// fs/promises access mock — controls which git state paths appear to exist
const fsAccess = vi.fn();

vi.mock("fs/promises", () => ({
  access: fsAccess,
}));

vi.mock("simple-git", () => ({
  simpleGit: vi.fn(() => ({
    add,
    status,
    commit,
    getRemotes,
    push,
    checkIsRepo,
    init,
    log,
    raw,
    fetch,
    pull,
  })),
}));

describe("GitOps", () => {
  beforeEach(() => {
    vi.resetModules();
    add.mockReset();
    status.mockReset();
    commit.mockReset();
    getRemotes.mockReset();
    push.mockReset();
    checkIsRepo.mockReset();
    init.mockReset();
    log.mockReset();
    raw.mockReset();
    fetch.mockReset();
    pull.mockReset();
    fsAccess.mockReset();

    checkIsRepo.mockResolvedValue(true);
    commit.mockResolvedValue({ commit: "abc1234" });
    status.mockResolvedValue({ staged: ["notes/test.md"] });
    getRemotes.mockResolvedValue([{ name: "origin" }]);
    // Default: no git conflict state files present
    fsAccess.mockRejectedValue(new Error("ENOENT"));
  });

  it("throws when commit fails", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    commit.mockRejectedValueOnce(new Error("signing failed"));

    await expect(git.commit("remember: test", ["notes/test.md"])).rejects.toThrow(
      "Git commit failed: signing failed",
    );
  });

  it("passes explicit file paths to git commit so stray staged files are never swept in", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    commit.mockResolvedValueOnce({ commit: "abc1234" });

    await git.commit("remember: test", ["notes/my-note.md"]);

    expect(add).toHaveBeenCalledWith(["notes/my-note.md"]);
    expect(commit).toHaveBeenCalledWith(expect.any(String), ["notes/my-note.md"]);
  });

  it("falls back to notesRelDir/ when no files are specified, scoping the commit to the notes directory", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo", ".mnemonic/notes");
    await git.init();

    commit.mockResolvedValueOnce({ commit: "abc1234" });

    await git.commit("chore: init vault", []);

    expect(add).toHaveBeenCalledWith([".mnemonic/notes/"]);
    expect(commit).toHaveBeenCalledWith(expect.any(String), [".mnemonic/notes/"]);
  });

  it("returns false when there is nothing staged to commit", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    status.mockResolvedValueOnce({ staged: [] });

    await expect(git.commit("remember: test", ["notes/test.md"])).resolves.toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });

  it("returns failed status when push fails", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    push.mockRejectedValueOnce(new Error("network down"));

    const result = await git.pushWithStatus();
    expect(result.status).toBe("failed");
    expect((result as Extract<PushResult, { status: "failed" }>).error).toContain("network down");
  });

  it("retries git.add() on transient index.lock errors", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    // First add() call fails with index.lock, second succeeds
    add.mockRejectedValueOnce(new Error("Unable to create '.git/index.lock': File exists"));
    add.mockResolvedValueOnce(undefined);
    status.mockResolvedValueOnce({ staged: ["notes/test.md"] });
    commit.mockResolvedValueOnce({ commit: "abc1234" });

    const result = await git.commitWithStatus("remember: test", ["notes/test.md"]);

    expect(result.status).toBe("committed");
    expect(add).toHaveBeenCalledTimes(2);
  });

  it("returns add failure with operation='add' when all retries exhausted", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    // All add() calls fail with index.lock
    add.mockRejectedValue(new Error("Unable to create '.git/index.lock': File exists"));

    const result = await git.commitWithStatus("remember: test", ["notes/test.md"]);

    expect(result.status).toBe("failed");
    const failedResult = result as Extract<CommitResult, { status: "failed" }>;
    expect(failedResult.operation).toBe("add");
    expect(failedResult.error).toContain("index.lock");
    expect(commit).not.toHaveBeenCalled();
  });

  it("reports a failure when git commit resolves without a commit hash (silent hook rejection)", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    // simple-git resolves instead of throwing when git exits non-zero without stderr.
    commit.mockResolvedValueOnce({ commit: "", branch: "", author: null, root: false });

    const result = await git.commitWithStatus("remember: test", ["notes/test.md"]);

    expect(result.status).toBe("failed");
    const failedResult = result as Extract<CommitResult, { status: "failed" }>;
    expect(failedResult.operation).toBe("commit");
    expect(failedResult.error).toContain("without creating a commit");
  });

  it("checks only the scoped paths for staged changes", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    // Unrelated staged files outside the scope must not trigger a commit attempt.
    status.mockResolvedValueOnce({ staged: [] });

    const result = await git.commitWithStatus("remember: test", ["notes/test.md"]);

    expect(status).toHaveBeenCalledWith(["--", "notes/test.md"]);
    expect(result).toEqual({ status: "skipped", reason: "no-changes" });
    expect(commit).not.toHaveBeenCalled();
  });

  it("returns commit failure with operation='commit' when commit fails after successful add", async () => {
    const { GitOps } = await import("../src/git.js");
    const git = new GitOps("/tmp/repo");
    await git.init();

    add.mockResolvedValueOnce(undefined);
    status.mockResolvedValueOnce({ staged: ["notes/test.md"] });
    commit.mockRejectedValueOnce(new Error("signing failed"));

    const result = await git.commitWithStatus("remember: test", ["notes/test.md"]);

    expect(result.status).toBe("failed");
    const failedResult = result as Extract<CommitResult, { status: "failed" }>;
    expect(failedResult.operation).toBe("commit");
    expect(failedResult.error).toContain("signing failed");
  });

  it("serializes concurrent same-repo commit mutations", async () => {
    const { GitOps } = await import("../src/git.js");
    const firstCommitGate = deferred<void>();
    const firstAddStarted = deferred<void>();
    let activeAdds = 0;
    let maxConcurrentAdds = 0;
    let addCallCount = 0;

    add.mockImplementation(async () => {
      addCallCount += 1;
      activeAdds += 1;
      maxConcurrentAdds = Math.max(maxConcurrentAdds, activeAdds);

      if (addCallCount === 1) {
        firstAddStarted.resolve();
      }

      await Promise.resolve();
      activeAdds -= 1;
    });

    status.mockResolvedValue({ staged: ["notes/test.md"] });
    commit.mockImplementation(async () => {
      if (addCallCount === 1) {
        await firstCommitGate.promise;
      }
      return { commit: "abc1234" };
    });

    const gitA = new GitOps("/tmp/repo");
    const gitB = new GitOps("/tmp/repo");
    await gitA.init();
    await gitB.init();

    const first = gitA.commitWithStatus("remember: first", ["notes/first.md"]);
    await firstAddStarted.promise;
    const second = gitB.commitWithStatus("remember: second", ["notes/second.md"]);
    await Promise.resolve();

    expect(addCallCount).toBe(1);
    expect(maxConcurrentAdds).toBe(1);

    firstCommitGate.resolve();

    await expect(first).resolves.toMatchObject({ status: "committed" });
    await expect(second).resolves.toMatchObject({ status: "committed" });
    expect(addCallCount).toBe(2);
    expect(maxConcurrentAdds).toBe(1);
  });

  it("releases the same-repo mutation lock after a commit failure", async () => {
    const { GitOps } = await import("../src/git.js");
    const gitA = new GitOps("/tmp/repo");
    const gitB = new GitOps("/tmp/repo");
    await gitA.init();
    await gitB.init();

    add.mockResolvedValue(undefined);
    status.mockResolvedValue({ staged: ["notes/test.md"] });
    commit.mockRejectedValueOnce(new Error("signing failed"));
    commit.mockResolvedValueOnce({ commit: "abc1234" });

    await expect(
      gitA.commitWithStatus("remember: first", ["notes/first.md"]),
    ).resolves.toMatchObject({
      status: "failed",
      operation: "commit",
    });

    await expect(
      gitB.commitWithStatus("remember: second", ["notes/second.md"]),
    ).resolves.toMatchObject({
      status: "committed",
    });
  });

  describe("sync", () => {
    it("returns hasRemote:false when no remotes configured", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      getRemotes.mockResolvedValueOnce([]);

      const result = await git.sync();

      expect(result).toEqual({
        hasRemote: false,
        pulledNoteIds: [],
        deletedNoteIds: [],
        pushedCommits: 0,
      });
      expect(fetch).not.toHaveBeenCalled();
    });

    it("returns hasRemote:true with empty arrays when no notes changed", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("2\n"); // countUnpushedCommits
      log.mockResolvedValueOnce({ latest: { hash: "abc123" } }); // currentHead
      pull.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce(""); // diffNotesSince — no changes
      push.mockResolvedValueOnce(undefined);

      const result = await git.sync();

      expect(result).toEqual({
        hasRemote: true,
        pulledNoteIds: [],
        deletedNoteIds: [],
        pushedCommits: 2,
      });
      expect(fetch).toHaveBeenCalledOnce();
      expect(pull).toHaveBeenCalledWith(["--rebase"]);
      expect(push).toHaveBeenCalledOnce();
    });

    it("returns pulledNoteIds for added and modified notes", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("0\n"); // countUnpushedCommits
      log.mockResolvedValueOnce({ latest: { hash: "deadbeef" } }); // currentHead
      pull.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("A\0notes/note-added.md\0M\0notes/note-modified.md\0"); // diffNotesSince
      push.mockResolvedValueOnce(undefined);

      const result = await git.sync();

      expect(result.hasRemote).toBe(true);
      expect(result.pulledNoteIds).toEqual(["note-added", "note-modified"]);
      expect(result.deletedNoteIds).toEqual([]);
    });

    it("returns deletedNoteIds for deleted notes", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("1\n"); // countUnpushedCommits
      log.mockResolvedValueOnce({ latest: { hash: "cafebabe" } }); // currentHead
      pull.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("D\0notes/old-note.md\0"); // diffNotesSince
      push.mockResolvedValueOnce(undefined);

      const result = await git.sync();

      expect(result.hasRemote).toBe(true);
      expect(result.pulledNoteIds).toEqual([]);
      expect(result.deletedNoteIds).toEqual(["old-note"]);
    });

    it("reports a renamed note as its old id deleted and its new id pulled", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("0\n");
      log.mockResolvedValueOnce({ latest: { hash: "feedface" } });
      pull.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("D\0notes/old-name.md\0A\0notes/new-name.md\0"); // a rename under --no-renames
      push.mockResolvedValueOnce(undefined);

      const result = await git.sync();

      expect(raw).toHaveBeenCalledWith(expect.arrayContaining(["--no-renames", "-z"]));
      expect(result.pulledNoteIds).toEqual(["new-name"]);
      expect(result.deletedNoteIds).toEqual(["old-name"]);
    });

    it("ignores non-md files in diff output", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("0\n");
      log.mockResolvedValueOnce({ latest: { hash: "11223344" } });
      pull.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce(
        "A\0notes/note.md\0A\0notes/embeddings.json\0M\0notes/config.toml\0",
      );
      push.mockResolvedValueOnce(undefined);

      const result = await git.sync();

      expect(result.pulledNoteIds).toEqual(["note"]);
    });

    it("returns gitError with phase:fetch when fetch fails", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockRejectedValueOnce(new Error("remote unreachable"));

      const result = await git.sync();

      expect(result.hasRemote).toBe(true);
      expect(result.pulledNoteIds).toEqual([]);
      expect(result.deletedNoteIds).toEqual([]);
      expect(result.pushedCommits).toBe(0);
      expect(result.gitError).toEqual({
        phase: "fetch",
        message: "remote unreachable",
        isConflict: false,
      });
    });

    it("returns gitError with isConflict:true when pull fails and status shows conflicted files", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("0\n"); // countUnpushedCommits
      log.mockResolvedValueOnce({ latest: { hash: "deadbeef" } }); // currentHead
      pull.mockRejectedValueOnce(new Error("pull failed"));
      // getConflictFiles calls status()
      status.mockResolvedValueOnce({ staged: [], conflicted: ["notes/foo.md", "notes/bar.md"] });

      const result = await git.sync();

      expect(result.gitError?.phase).toBe("pull");
      expect(result.gitError?.isConflict).toBe(true);
      expect(
        (result.gitError as Extract<SyncGitError, { isConflict: true }> | undefined)?.conflictFiles,
      ).toEqual(["notes/foo.md", "notes/bar.md"]);
    });

    it("returns gitError with isConflict:true when git state files indicate rebase in progress", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("0\n");
      log.mockResolvedValueOnce({ latest: { hash: "deadbeef" } });
      pull.mockRejectedValueOnce(new Error("error: could not apply abc1234"));
      // git status shows no conflicted files (edge case) but rebase-merge dir exists
      status.mockResolvedValueOnce({ staged: [], conflicted: [] });
      // First access call (.git/rebase-merge) resolves → rebase in progress
      fsAccess.mockResolvedValueOnce(undefined);

      const result = await git.sync();

      expect(result.gitError?.phase).toBe("pull");
      expect(result.gitError?.isConflict).toBe(true);
    });

    it("returns gitError with isConflict:false when pull fails for non-conflict reasons", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("0\n");
      log.mockResolvedValueOnce({ latest: { hash: "deadbeef" } });
      pull.mockRejectedValueOnce(new Error("fatal: repository not found"));
      // No conflicted files, no git state files
      status.mockResolvedValueOnce({ staged: [], conflicted: [] });
      fsAccess.mockRejectedValue(new Error("ENOENT")); // no state files

      const result = await git.sync();

      expect(result.gitError?.phase).toBe("pull");
      expect(result.gitError?.isConflict).toBe(false);
    });

    it("returns partial success with gitError when push fails after successful pull", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("1\n"); // countUnpushedCommits
      log.mockResolvedValueOnce({ latest: { hash: "aabbccdd" } }); // currentHead
      pull.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("A\0notes/synced-note.md\0"); // diffNotesSince
      push.mockRejectedValueOnce(new Error("rejected: non-fast-forward"));

      const result = await git.sync();

      // Pull succeeded — pulled notes should be present
      expect(result.hasRemote).toBe(true);
      expect(result.pulledNoteIds).toEqual(["synced-note"]);
      expect(result.pushedCommits).toBe(0);
      expect(result.gitError).toEqual({
        phase: "push",
        message: "rejected: non-fast-forward",
        isConflict: false,
      });
    });

    it("uses custom notesRelDir when diffing notes", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/project", ".mnemonic/notes");
      await git.init();

      fetch.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("0\n");
      log.mockResolvedValueOnce({ latest: { hash: "aabbccdd" } });
      pull.mockResolvedValueOnce(undefined);
      raw.mockResolvedValueOnce("A\0.mnemonic/notes/proj-note.md\0"); // diffNotesSince with project prefix
      push.mockResolvedValueOnce(undefined);

      const result = await git.sync();

      expect(result.pulledNoteIds).toEqual(["proj-note"]);
    });

    it("returns staged and modified files from status()", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      status.mockResolvedValueOnce({
        staged: ["notes/note1.md", "notes/note2.md"],
        modified: ["notes/note3.md"],
        conflicted: [],
      });

      const result = await git.status();

      expect(result.staged).toEqual(["notes/note1.md", "notes/note2.md"]);
      expect(result.modified).toEqual(["notes/note3.md"]);
    });

    it("returns empty arrays when git is disabled", async () => {
      process.env.DISABLE_GIT = "true";
      vi.resetModules();

      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      const result = await git.status();

      expect(result.staged).toEqual([]);
      expect(result.modified).toEqual([]);

      delete process.env.DISABLE_GIT;
    });

    it("returns empty arrays when status() throws", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      status.mockRejectedValueOnce(new Error("not a git repository"));

      const result = await git.status();

      expect(result.staged).toEqual([]);
      expect(result.modified).toEqual([]);
    });
  });

  describe("getLastCommit", () => {
    it("returns last commit for a file", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      log.mockResolvedValueOnce({
        latest: {
          hash: "abc123",
          message: "feat: add test note",
          date: "2026-03-20T10:00:00Z",
        },
      });

      const result = await git.getLastCommit("notes/test.md");

      expect(result).toEqual({
        hash: "abc123",
        message: "feat: add test note",
        timestamp: "2026-03-20T10:00:00Z",
      });
      expect(log).toHaveBeenCalledWith({ maxCount: 1, file: "notes/test.md" });
    });

    it("returns null when file has no git history", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      log.mockResolvedValueOnce({ latest: null });

      const result = await git.getLastCommit("notes/new-file.md");

      expect(result).toBeNull();
    });

    it("returns null when git throws", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      log.mockRejectedValueOnce(new Error("not a git repository"));

      const result = await git.getLastCommit("notes/test.md");

      expect(result).toBeNull();
    });

    it("returns null when git is disabled", async () => {
      process.env.DISABLE_GIT = "true";
      vi.resetModules();

      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      const result = await git.getLastCommit("notes/test.md");

      expect(result).toBeNull();

      delete process.env.DISABLE_GIT;
    });
  });

  describe("getRecentCommits", () => {
    it("returns recent commits for a file", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      raw.mockResolvedValueOnce(
        [
          "abc123\t2026-03-20T10:00:00Z\tfeat: latest",
          "def456\t2026-03-19T10:00:00Z\tfix: previous",
        ].join("\n"),
      );

      const result = await git.getRecentCommits("notes/test.md", 2);

      expect(result).toEqual([
        { hash: "abc123", message: "feat: latest", timestamp: "2026-03-20T10:00:00Z" },
        { hash: "def456", message: "fix: previous", timestamp: "2026-03-19T10:00:00Z" },
      ]);
      expect(raw).toHaveBeenCalledWith([
        "log",
        "--follow",
        "--format=%H%x09%cI%x09%s",
        "-n",
        "2",
        "--",
        "notes/test.md",
      ]);
    });

    it("returns empty array when file has no git history", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      raw.mockResolvedValueOnce("");

      const result = await git.getRecentCommits("notes/new-file.md");

      expect(result).toEqual([]);
    });

    it("returns empty array when git throws", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      raw.mockRejectedValueOnce(new Error("not a git repository"));

      const result = await git.getRecentCommits("notes/test.md");

      expect(result).toEqual([]);
    });

    it("returns empty array when git is disabled", async () => {
      process.env.DISABLE_GIT = "true";
      vi.resetModules();

      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      const result = await git.getRecentCommits("notes/test.md");

      expect(result).toEqual([]);

      delete process.env.DISABLE_GIT;
    });
  });

  describe("getFileHistory", () => {
    it("returns recent commits for a file using --follow and the requested limit", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      raw.mockResolvedValueOnce(
        [
          "abc123\t2026-03-20T10:00:00Z\tfeat: latest",
          "def456\t2026-03-19T10:00:00Z\tfix: previous",
        ].join("\n"),
      );

      const result = await git.getFileHistory("notes/test.md", 2);

      expect(result).toEqual([
        { hash: "abc123", message: "feat: latest", timestamp: "2026-03-20T10:00:00Z" },
        { hash: "def456", message: "fix: previous", timestamp: "2026-03-19T10:00:00Z" },
      ]);
      expect(raw).toHaveBeenCalledWith([
        "log",
        "--follow",
        "--format=%H%x09%cI%x09%s",
        "-n",
        "2",
        "--",
        "notes/test.md",
      ]);
    });

    it("returns empty array when git history lookup fails", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      raw.mockRejectedValueOnce(new Error("not a git repository"));

      const result = await git.getFileHistory("notes/test.md", 3);

      expect(result).toEqual([]);
    });
  });

  describe("getCommitStats", () => {
    it("parses whole-commit numstat output into compact commit stats", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      raw.mockResolvedValueOnce("12\t3\tnotes/test.md\n5\t0\tnotes/other.md\n");

      const result = await git.getCommitStats("notes/test.md", "abc123");

      expect(result).toEqual({ additions: 17, deletions: 3, filesChanged: 2 });
      expect(raw).toHaveBeenCalledWith(["show", "--format=", "--numstat", "abc123"]);
    });

    it("returns null when stats lookup fails", async () => {
      const { GitOps } = await import("../src/git.js");
      const git = new GitOps("/tmp/repo");
      await git.init();

      raw.mockRejectedValueOnce(new Error("bad revision"));

      const result = await git.getCommitStats("notes/test.md", "abc123");

      expect(result).toBeNull();
    });
  });
});
