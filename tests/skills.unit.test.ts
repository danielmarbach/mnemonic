import { describe, expect, it } from "vitest";
import { readdir } from "fs/promises";
import os from "os";
import path from "path";
import { SKILLS_EXTENSION_ID } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

import { bundledSkillsDir, createServerWithBundledSkills } from "../src/skills.js";

const info = { name: "skills-test", version: "0.0.0" };

describe("bundled skills", () => {
  it("every bundled skill folder loads under strict validation", async () => {
    const folders = (await readdir(bundledSkillsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    const catalog = await loadSkills(bundledSkillsDir, { strict: true });

    expect(catalog.entries.map((skill) => skill.frontmatter.name).sort()).toEqual(folders);
    expect(catalog.entries.map((skill) => skill.uri)).toContain(
      "skill://mnemonic-rpi-workflow/SKILL.md",
    );
  });

  it("declares the skills extension capability when the bundled folder loads", async () => {
    const server = await createServerWithBundledSkills(info, {});

    expect(server.server.getCapabilities().extensions).toHaveProperty(SKILLS_EXTENSION_ID);
  });

  it("leaves the server without skills when the folder is missing", async () => {
    const missingDir = path.join(os.tmpdir(), `mnemonic-no-skills-${process.pid}-${Date.now()}`);

    const server = await createServerWithBundledSkills(info, {}, missingDir);

    expect(server.server.getCapabilities().extensions?.[SKILLS_EXTENSION_ID]).toBeUndefined();
  });
});
