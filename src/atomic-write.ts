import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import { attempt } from "./error-utils.js";

// Unique temp name: concurrent writers sharing one would rename each other's file away.
export async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.tmp-${randomUUID()}`;
  await fs.writeFile(tmpPath, content, "utf-8");
  const renamed = await attempt("atomic-write:rename", () => fs.rename(tmpPath, filePath));
  if (!renamed.ok) {
    await attempt("atomic-write:cleanup-tmp", () => fs.rm(tmpPath, { force: true }));
    throw renamed.error;
  }
}
