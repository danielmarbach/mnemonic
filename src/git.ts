import { getErrorMessage } from "./error-utils.js";
import { debugLog } from "./error-utils.js";
import { access } from "fs/promises";
import path from "path";
import { simpleGit, SimpleGit } from "simple-git";
import { isoDateString, type ISO8601DateString } from "./brands.js";
import { GitLockRetriesExhaustedError } from "./domain-errors.js";
import { runExclusive } from "./concurrency.js";

const mutationLocks = new Map<string, Promise<void>>();

// simple-git v4 strips inherited GIT_* variables; let launchers keep setting the commit identity.
const GIT_IDENTITY_ENV = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_DATE",
];

const SILENT_COMMIT_FAILURE =
  "git commit exited without creating a commit and printed no error " +
  "(for example, a hook rejected it without output)";

export class GitOperationError extends Error {
  constructor(operation: "add" | "commit" | "push", cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Git ${operation} failed: ${detail}`);
    this.name = "GitOperationError";
  }
}

export type SyncGitError =
  | { phase: "fetch" | "pull" | "push"; message: string; isConflict: false }
  | { phase: "pull"; message: string; isConflict: true; conflictFiles: string[] };

export interface LastCommit {
  hash: string;
  message: string;
  timestamp: string;
}

export interface NoteHistoryDates {
  /** Author date of the oldest commit that touched the file. */
  firstAuthoredAt: ISO8601DateString;
  /** Committer date of the newest commit that touched the file. */
  lastCommittedAt: ISO8601DateString;
}

export interface CommitStats {
  additions: number;
  deletions: number;
  filesChanged: number;
}

export interface SyncResult {
  hasRemote: boolean;
  /** Note ids that arrived or changed during pull (need re-embedding) */
  pulledNoteIds: string[];
  /** Note ids that were deleted on remote */
  deletedNoteIds: string[];
  /** Number of local commits pushed to remote */
  pushedCommits: number;
  /** Set when any git operation in the sync sequence failed */
  gitError?: SyncGitError;
}

export type CommitResult =
  | { status: "committed" }
  | { status: "skipped"; reason: "git-disabled" | "no-changes" }
  | { status: "failed"; reason: "error"; operation?: "add" | "commit"; error: string };

export type PushResult =
  | { status: "pushed" }
  | {
      status: "skipped";
      reason:
        "git-disabled" | "no-remote" | "auto-push-disabled" | "commit-failed" | "read-only-vault";
    }
  | { status: "failed"; error: string };

export class GitOps {
  private git!: SimpleGit;
  private readonly gitRoot: string;
  /**
   * Notes directory path relative to gitRoot used by diffNotesSince.
   * "notes" for main vault, ".mnemonic/notes" for project vaults.
   */
  private readonly notesRelDir: string;
  private enabled: boolean;

  constructor(gitRoot: string, notesRelDir: string = "notes") {
    this.gitRoot = path.resolve(gitRoot);
    this.notesRelDir = notesRelDir;
    this.enabled = process.env["DISABLE_GIT"] !== "true";
  }

  /** Absolute path of the git checkout that commits are made in. */
  get root(): string {
    return this.gitRoot;
  }

  async init(): Promise<void> {
    // Defer simpleGit construction until here — the vault directory is
    // created by Storage.init() before GitOps.init() is called.
    this.git = simpleGit({ baseDir: this.gitRoot, allowEnvironment: GIT_IDENTITY_ENV });
    if (!this.enabled) return;
    const isRepo = await this.git.checkIsRepo().catch(() => false);
    if (!isRepo) {
      await this.git.init();
      console.error("[git] Initialized new repository");
    }
  }

  /**
   * Commit files to the git repo. Files should be paths relative to gitRoot.
   * Callers are responsible for building the correct paths (including any
   * .mnemonic/ prefix for project vaults).
   *
   * Message format protocol:
   * - First line: tool(action): Brief description (50 chars max recommended)
   * - Body (optional): Additional details with standardized fields
   *
   * Standard body fields:
   * - Note: <id> (<title>)
   * - Notes: <count> notes affected
   * - Project: <project-name>
   * - Scope: project|global
   * - Tags: <tag1>, <tag2>
   * - Relationship: <from-id> <type> <to-id>
   * - Mode: <mode> (for consolidation)
   * - Files: <file1>, <file2>
   */
  async commit(message: string, files: string[], body?: string): Promise<boolean> {
    const result = await this.commitWithStatus(message, files, body);
    if (result.status === "failed") {
      throw new GitOperationError("commit", result.error ?? "unknown commit failure");
    }
    return result.status === "committed";
  }

  async commitWithStatus(message: string, files: string[], body?: string): Promise<CommitResult> {
    if (!this.enabled) return { status: "skipped", reason: "git-disabled" };

    return this.withMutationLock(async () => {
      // Scope every add+commit to only the paths mnemonic manages.
      // Never commit files outside the vault — e.g. src/ or test/ changes
      // that happen to be staged in the same repo.
      const scopedFiles = files.length > 0 ? files : [`${this.notesRelDir}/`];

      const addResult = await this.addWithRetry(scopedFiles);
      if (addResult.status === "failed") {
        return addResult;
      }

      try {
        // Only staged changes inside the scoped paths count. Unrelated staged
        // files elsewhere in the checkout would not be part of this commit.
        const status = await this.git.status(["--", ...scopedFiles]);
        if (status.staged.length === 0) return { status: "skipped", reason: "no-changes" };

        const fullMessage = body ? `${message}\n\n${body}` : message;
        const result = await this.retryLockErrors("commit", () =>
          this.git.commit(fullMessage, scopedFiles),
        );

        // simple-git only raises when git writes to stderr. A commit that exits
        // non-zero silently (e.g. a pre-commit hook that rejects without output)
        // resolves with an empty hash, so treat that as a failure.
        if (!result?.commit) {
          const errMessage = SILENT_COMMIT_FAILURE;
          debugLog("git:commit", `failed: ${errMessage}`);
          console.error(`[git] Commit failed: ${errMessage}`);
          return { status: "failed", reason: "error", operation: "commit", error: errMessage };
        }

        const displayMessage = body ? `${message} [...]` : message;
        console.error(`[git] Committed: ${displayMessage}`);
        return { status: "committed" };
      } catch (err) {
        const errMessage = getErrorMessage(err);
        debugLog("git:commit", `failed: ${errMessage}`);
        console.error(`[git] Commit failed: ${errMessage}`);
        return { status: "failed", reason: "error", operation: "commit", error: errMessage };
      }
    });
  }

  /**
   * Retry git.add() with exponential backoff for transient index.lock errors.
   * Returns a CommitResult-like object for add failures.
   */
  private async addWithRetry(files: string[]): Promise<CommitResult> {
    try {
      await this.retryLockErrors("add", () => this.git.add(files));
      return { status: "committed" };
    } catch (err) {
      const errMessage = getErrorMessage(err);
      debugLog("git:add", `failed: ${errMessage}`);
      console.error(`[git] add() failed: ${errMessage}`);
      return { status: "failed", reason: "error", operation: "add", error: errMessage };
    }
  }

  /**
   * Get git status for checking uncommitted changes.
   * Returns staged and modified files.
   */
  async status(): Promise<{ staged: string[]; modified: string[] }> {
    if (!this.enabled) return { staged: [], modified: [] };
    try {
      const status = await this.git.status();
      return {
        staged: status.staged,
        modified: status.modified,
      };
    } catch (err) {
      debugLog("git:status", `failed: ${getErrorMessage(err)}`);
      return { staged: [], modified: [] };
    }
  }

  /**
   * Bidirectional sync: fetch → count unpushed local commits → pull (rebase)
   * → push. Returns details about what changed so callers can trigger
   * re-embedding for notes that arrived from the remote.
   */
  async sync(): Promise<SyncResult> {
    const empty: SyncResult = {
      hasRemote: false,
      pulledNoteIds: [],
      deletedNoteIds: [],
      pushedCommits: 0,
    };

    if (!this.enabled) return empty;

    return this.withMutationLock(async () => {
      const remotes = await this.git.getRemotes();
      if (remotes.length === 0) return empty;

      const withRemote: Pick<
        SyncResult,
        "hasRemote" | "pulledNoteIds" | "deletedNoteIds" | "pushedCommits"
      > = {
        hasRemote: true,
        pulledNoteIds: [],
        deletedNoteIds: [],
        pushedCommits: 0,
      };

      try {
        await this.retryLockErrors("fetch", () => this.git.fetch());
      } catch (err) {
        const message = getErrorMessage(err);
        console.error(`[git] Sync fetch failed: ${message}`);
        return { ...withRemote, gitError: { phase: "fetch", message, isConflict: false } };
      }

      const unpushed = await this.countUnpushedCommits();
      const localHead = await this.currentHead();

      try {
        await this.retryLockErrors("pull", () => this.git.pull(["--rebase"]));
        console.error("[git] Pulled (rebase)");
      } catch (err) {
        const message = getErrorMessage(err);
        console.error(`[git] Sync pull failed: ${message}`);
        const conflictFiles = await this.getConflictFiles();
        const isConflict = conflictFiles.length > 0 || (await this.isConflictInProgress());
        if (isConflict) {
          return {
            ...withRemote,
            gitError: {
              phase: "pull",
              message,
              isConflict: true as const,
              conflictFiles,
            },
          };
        }
        return {
          ...withRemote,
          gitError: { phase: "pull", message, isConflict: false as const },
        };
      }

      const { pulledNoteIds, deletedNoteIds } = await this.diffNotesSince(localHead);

      try {
        await this.retryLockErrors("push", () => this.git.push());
        console.error(`[git] Pushed ${unpushed} local commit(s)`);
      } catch (err) {
        const message = getErrorMessage(err);
        console.error(`[git] Sync push failed: ${message}`);
        return {
          hasRemote: true,
          pulledNoteIds,
          deletedNoteIds,
          pushedCommits: 0,
          gitError: { phase: "push", message, isConflict: false },
        };
      }

      return { hasRemote: true, pulledNoteIds, deletedNoteIds, pushedCommits: unpushed };
    });
  }

  private async getConflictFiles(): Promise<string[]> {
    try {
      const status = await this.git.status();
      return status.conflicted;
    } catch (err) {
      debugLog("git:conflict-files", `failed: ${getErrorMessage(err)}`);
      return [];
    }
  }

  /**
   * Checks git's internal state files to detect an in-progress rebase or merge conflict.
   * Language-independent: these paths are git internals, not localized error messages.
   */
  private async isConflictInProgress(): Promise<boolean> {
    const gitDir = path.join(this.gitRoot, ".git");
    const statePaths = [
      path.join(gitDir, "rebase-merge"), // interactive / --merge rebase
      path.join(gitDir, "rebase-apply"), // --apply strategy rebase
      path.join(gitDir, "MERGE_HEAD"), // plain merge conflict
    ];
    for (const p of statePaths) {
      try {
        await access(p);
        return true;
      } catch {
        debugLog("git:conflict-check", `state path not found: ${p}`);
        // not present — try next
      }
    }
    return false;
  }

  /** Push only — used after individual remember/update/forget commits */
  async push(): Promise<void> {
    await this.pushWithStatus();
  }

  async pushWithStatus(): Promise<PushResult> {
    if (!this.enabled) return { status: "skipped", reason: "git-disabled" };
    return this.withMutationLock(async () => {
      try {
        const remotes = await this.git.getRemotes();
        if (remotes.length === 0) return { status: "skipped", reason: "no-remote" };
        await this.retryLockErrors("push", () => this.git.push());
        console.error("[git] Pushed");
        return { status: "pushed" };
      } catch (err) {
        const message = getErrorMessage(err);
        console.error(`[git] Push failed: ${message}`);
        return { status: "failed", error: message };
      }
    });
  }

  /** Push to a specific branch. Used for writable attached vaults with pushBranch configured. */
  async pushBranch(branch: string): Promise<PushResult> {
    if (!this.enabled) return { status: "skipped", reason: "git-disabled" };
    return this.withMutationLock(async () => {
      try {
        const remotes = await this.git.getRemotes();
        if (remotes.length === 0) return { status: "skipped", reason: "no-remote" };
        await this.retryLockErrors("push", () =>
          this.git.push(["origin", `HEAD:refs/heads/${branch}`]),
        );
        console.error(`[git] Pushed to ${branch}`);
        return { status: "pushed" };
      } catch (err) {
        const message = getErrorMessage(err);
        console.error(`[git] Push to ${branch} failed: ${message}`);
        return { status: "failed", error: message };
      }
    });
  }

  private withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    return runExclusive(mutationLocks, this.gitRoot, operation);
  }

  private async retryLockErrors<T>(operationName: string, operation: () => Promise<T>): Promise<T> {
    const maxRetries = 3;
    const baseDelayMs = 50;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        return await operation();
      } catch (err) {
        const errMessage = getErrorMessage(err);
        if (this.isLockError(errMessage) && attempt < maxRetries - 1) {
          const delayMs = baseDelayMs * Math.pow(2, attempt);
          console.error(
            `[git] ${operationName}() lock contention, retrying in ${delayMs}ms (attempt ${attempt + 1}/${maxRetries})`,
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }

        throw err;
      }
    }

    throw new GitLockRetriesExhaustedError(operationName);
  }

  private isLockError(errMessage: string): boolean {
    return errMessage.includes("index.lock") || errMessage.includes("File exists");
  }

  /**
   * Get the last commit that touched a specific file.
   * Returns null when the file has no git history or the repo is unavailable.
   */
  async getLastCommit(filePath: string): Promise<LastCommit | null> {
    if (!this.enabled) return null;
    try {
      const log = await this.git.log({ maxCount: 1, file: filePath });
      const entry = log.latest;
      if (!entry) return null;
      return {
        hash: entry.hash,
        message: entry.message,
        timestamp: entry.date,
      };
    } catch (err) {
      debugLog("git:last-commit", `failed: ${getErrorMessage(err)}`);
      return null;
    }
  }

  /** Null when the file has no git history or the repo is unavailable. */
  async getNoteHistoryDates(filePath: string): Promise<NoteHistoryDates | null> {
    if (!this.enabled) return null;
    try {
      const output = await this.git.raw(["log", "--follow", "--format=%aI%x09%cI", "--", filePath]);
      const entries = output
        .split("\n")
        .map((line) => line.trim().split("\t"))
        .flatMap(([authoredAt, committedAt]) => {
          const authored = Date.parse(authoredAt ?? "");
          const committed = Date.parse(committedAt ?? "");
          return Number.isNaN(authored) || Number.isNaN(committed) ? [] : [{ authored, committed }];
        });
      const newest = entries[0];
      const oldest = entries[entries.length - 1];
      if (!newest || !oldest) return null;
      return {
        firstAuthoredAt: isoDateString(new Date(oldest.authored).toISOString()),
        lastCommittedAt: isoDateString(new Date(newest.committed).toISOString()),
      };
    } catch (err) {
      debugLog("git:note-history-dates", `failed: ${getErrorMessage(err)}`);
      return null;
    }
  }

  /**
   * Get the most recent commits that touched a specific file.
   * Returns empty array when the file has no git history or the repo is unavailable.
   */
  async getRecentCommits(filePath: string, limit: number = 5): Promise<LastCommit[]> {
    return this.getFileHistory(filePath, limit);
  }

  /**
   * Get the most recent commits that touched a specific file.
   * Returns empty array when the file has no git history or the repo is unavailable.
   */
  async getFileHistory(filePath: string, limit: number = 5): Promise<LastCommit[]> {
    if (!this.enabled) return [];
    try {
      const output = await this.git.raw([
        "log",
        "--follow",
        "--format=%H%x09%cI%x09%s",
        "-n",
        String(limit),
        "--",
        filePath,
      ]);

      return output
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [hash, timestamp, ...messageParts] = line.split("\t");
          return {
            hash: hash ?? "",
            timestamp: timestamp ?? "",
            message: messageParts.join("\t"),
          };
        })
        .filter((entry) => entry.hash && entry.timestamp && entry.message);
    } catch (err) {
      debugLog("git:log-entries", `failed: ${getErrorMessage(err)}`);
      return [];
    }
  }

  /**
   * Get compact diff stats for a specific commit and file path.
   * Returns null when stats cannot be derived.
   */
  async getCommitStats(filePath: string, commitHash: string): Promise<CommitStats | null> {
    if (!this.enabled) return null;
    void filePath;

    try {
      const output = await this.git.raw(["show", "--format=", "--numstat", commitHash]);

      let additions = 0;
      let deletions = 0;
      let filesChanged = 0;

      for (const line of output.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        const [addedRaw, deletedRaw] = trimmed.split("\t");
        if (addedRaw === undefined || deletedRaw === undefined) continue;

        additions += addedRaw === "-" ? 0 : parseInt(addedRaw, 10) || 0;
        deletions += deletedRaw === "-" ? 0 : parseInt(deletedRaw, 10) || 0;
        filesChanged += 1;
      }

      return { additions, deletions, filesChanged };
    } catch (err) {
      debugLog("git:commit-stats", `failed: ${getErrorMessage(err)}`);
      return null;
    }
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  private async currentHead(): Promise<string> {
    try {
      const log = await this.git.log({ maxCount: 1 });
      return log.latest?.hash ?? "";
    } catch (err) {
      debugLog("git:head", `failed: ${getErrorMessage(err)}`);
      return "";
    }
  }

  private async countUnpushedCommits(): Promise<number> {
    try {
      const result = await this.git.raw(["rev-list", "--count", "@{u}..HEAD"]);
      return parseInt(result.trim(), 10) || 0;
    } catch (err) {
      debugLog("git:unpushed-count", `failed: ${getErrorMessage(err)}`);
      return 0;
    }
  }

  /**
   * Returns note ids added/modified/deleted between sinceHash and HEAD,
   * scoped to this vault's notesRelDir.
   */
  private async diffNotesSince(
    sinceHash: string,
  ): Promise<{ pulledNoteIds: string[]; deletedNoteIds: string[] }> {
    if (!sinceHash) return { pulledNoteIds: [], deletedNoteIds: [] };

    try {
      const diff = await this.git.raw([
        "diff",
        "--name-status",
        "--no-renames",
        "-z",
        sinceHash,
        "HEAD",
        "--",
        `${this.notesRelDir}/`,
      ]);

      const pulledNoteIds: string[] = [];
      const deletedNoteIds: string[] = [];
      const prefix = `${this.notesRelDir}/`;

      const fields = diff.split("\0");
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const status = fields[i];
        const filePath = fields[i + 1];
        if (!status || !filePath || !filePath.endsWith(".md")) continue;

        const id = filePath.replace(prefix, "").replace(/\.md$/, "");

        if (status === "D") {
          deletedNoteIds.push(id);
        } else if (status === "A" || status === "M") {
          pulledNoteIds.push(id);
        }
      }

      return { pulledNoteIds, deletedNoteIds };
    } catch (err) {
      debugLog("git:diff-notes", `failed since=${sinceHash}: ${getErrorMessage(err)}`);
      return { pulledNoteIds: [], deletedNoteIds: [] };
    }
  }
}
