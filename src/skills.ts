import path from "path";
import {
  McpServer,
  type Implementation,
  type McpServerOptions,
} from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

import { attempt, attemptSync } from "./error-utils.js";

export const bundledSkillsDir = path.resolve(import.meta.dirname, "../skills");

const BUNDLED_SKILLS_CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "private" as const };

/**
 * Serves the skills shipped in the package over the MCP Skills extension (SEP-2640).
 * Fail-soft: a missing folder or unloadable catalog leaves the server without skills.
 */
export async function createServerWithBundledSkills(
  info: Implementation,
  options: Omit<McpServerOptions, "extensions">,
  skillsDir: string = bundledSkillsDir,
): Promise<McpServer> {
  const catalog = await attempt("skills:load", () =>
    loadSkills(skillsDir, {
      cacheHint: BUNDLED_SKILLS_CACHE_HINT,
      onWarning: (warning) =>
        console.error(`[mnemonic] skill skipped: ${warning.path}: ${warning.message}`),
    }),
  );
  if (catalog.ok) {
    const server = attemptSync(
      "skills:setup",
      () => new McpServer(info, { ...options, extensions: [catalog.value] }),
    );
    if (server.ok) return server.value;
  }

  return new McpServer(info, options);
}
