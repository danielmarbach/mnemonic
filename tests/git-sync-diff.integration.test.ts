import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GitOps } from "../src/git.js";
import { execFileAsync, initTestVaultRepo, tempDirs } from "./helpers/mcp.js";

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function writeNote(repoDir: string, notesRelDir: string, id: string): Promise<void> {
  const notePath = path.join(repoDir, notesRelDir, `${id}.md`);
  await mkdir(path.dirname(notePath), { recursive: true });
  await writeFile(notePath, `# ${id}\n\nShared body text for rename detection.\n`, "utf-8");
}

async function commitAll(repoDir: string, message: string): Promise<void> {
  await git(repoDir, "add", "-A");
  await git(repoDir, "commit", "-m", message);
}

/** A writer clone and a reader clone that share a bare remote with seeded notes. */
async function createRemoteWithTwoClones(
  notesRelDir: string,
  seedIds: string[],
): Promise<{ writerDir: string; readerDir: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "mnemonic-sync-diff-"));
  tempDirs.push(root);
  const remoteDir = path.join(root, "remote.git");
  const writerDir = path.join(root, "writer");
  const readerDir = path.join(root, "reader");
  await execFileAsync("git", ["init", "--bare", "--initial-branch=main", remoteDir]);
  await mkdir(writerDir);
  await initTestVaultRepo(writerDir);
  await git(writerDir, "checkout", "-B", "main");
  for (const id of seedIds) await writeNote(writerDir, notesRelDir, id);
  await commitAll(writerDir, "seed");
  await git(writerDir, "remote", "add", "origin", remoteDir);
  await git(writerDir, "push", "-u", "origin", "main");
  await execFileAsync("git", ["clone", remoteDir, readerDir]);
  await git(readerDir, "config", "user.name", "Test User");
  await git(readerDir, "config", "user.email", "test@example.com");
  await git(readerDir, "config", "commit.gpgsign", "false");
  return { writerDir, readerDir };
}

async function syncReader(
  readerDir: string,
  notesRelDir: string,
): Promise<{ pulledNoteIds: string[]; deletedNoteIds: string[] }> {
  const reader = new GitOps(readerDir, notesRelDir);
  await reader.init();
  const result = await reader.sync();
  expect(result.gitError).toBeUndefined();
  return { pulledNoteIds: result.pulledNoteIds, deletedNoteIds: result.deletedNoteIds };
}

describe("GitOps.sync note diff against a real remote", () => {
  it("reports a renamed note as old id deleted and new id pulled", async () => {
    const { writerDir, readerDir } = await createRemoteWithTwoClones("notes", ["old-note"]);
    await git(writerDir, "mv", "notes/old-note.md", "notes/new-note.md");
    await commitAll(writerDir, "rename");
    await git(writerDir, "push");

    const result = await syncReader(readerDir, "notes");

    expect(result.pulledNoteIds).toEqual(["new-note"]);
    expect(result.deletedNoteIds).toEqual(["old-note"]);
  });

  it("reports a renamed note in a project vault with its notes prefix stripped", async () => {
    const notesRelDir = ".mnemonic/notes";
    const { writerDir, readerDir } = await createRemoteWithTwoClones(notesRelDir, ["old-note"]);
    await rename(
      path.join(writerDir, notesRelDir, "old-note.md"),
      path.join(writerDir, notesRelDir, "new-note.md"),
    );
    await commitAll(writerDir, "rename");
    await git(writerDir, "push");

    const result = await syncReader(readerDir, notesRelDir);

    expect(result.pulledNoteIds).toEqual(["new-note"]);
    expect(result.deletedNoteIds).toEqual(["old-note"]);
  });

  it("reports deleting one note and adding a similar one as a delete plus a pull", async () => {
    const { writerDir, readerDir } = await createRemoteWithTwoClones("notes", ["source-a"]);
    await rm(path.join(writerDir, "notes", "source-a.md"));
    await writeNote(writerDir, "notes", "merged-b");
    await commitAll(writerDir, "consolidate");
    await git(writerDir, "push");

    const result = await syncReader(readerDir, "notes");

    expect(result.pulledNoteIds).toEqual(["merged-b"]);
    expect(result.deletedNoteIds).toEqual(["source-a"]);
  });

  it("reports note ids whose file names contain spaces", async () => {
    const { writerDir, readerDir } = await createRemoteWithTwoClones("notes", ["spaced note"]);
    await rm(path.join(writerDir, "notes", "spaced note.md"));
    await writeFile(path.join(writerDir, "notes", "other spaced.md"), "different\n", "utf-8");
    await commitAll(writerDir, "space paths");
    await git(writerDir, "push");

    const result = await syncReader(readerDir, "notes");

    expect(result.pulledNoteIds).toEqual(["other spaced"]);
    expect(result.deletedNoteIds).toEqual(["spaced note"]);
  });
});
