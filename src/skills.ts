import path from "path";
import type { McpServer } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

import { attempt } from "./error-utils.js";

export const bundledSkillsDir = path.resolve(import.meta.dirname, "../skills");

const BUNDLED_SKILLS_CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "private" as const };

/**
 * Serves the skills shipped in the package over the MCP Skills extension (SEP-2640).
 * Fail-soft: a missing folder or unloadable catalog leaves the server without skills.
 */
export async function registerBundledSkills(
  server: McpServer,
  skillsDir: string = bundledSkillsDir,
): Promise<void> {
  const catalog = await attempt("skills:load", () =>
    loadSkills(skillsDir, {
      cacheHint: BUNDLED_SKILLS_CACHE_HINT,
      onWarning: (warning) =>
        console.error(`[mnemonic] skill skipped: ${warning.path}: ${warning.message}`),
    }),
  );
  if (!catalog.ok) return;

  // attach is @experimental in the SDK; a wiring change must not take the server down.
  await attempt("skills:attach", () => catalog.value.attach(server));
}
