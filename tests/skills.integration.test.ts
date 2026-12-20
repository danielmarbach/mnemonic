import { describe, expect, it } from "vitest";
import { mkdtemp, readFile } from "fs/promises";
import os from "os";
import path from "path";

import { callLocalMcpMethod, tempDirs } from "./helpers/mcp.js";
import { bundledSkillsDir } from "../src/skills.js";

const RPI_SKILL_URI = "skill://mnemonic-rpi-workflow/SKILL.md";

async function newVault(): Promise<string> {
  const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-mcp-vault-"));
  tempDirs.push(vaultDir);
  return vaultDir;
}

describe("skills extension over MCP", () => {
  it("lists the bundled rpi workflow skill with its files", async () => {
    const response = await callLocalMcpMethod(await newVault(), 1, "skills/list", {});

    const skills = response.result?.["skills"] as
      | Array<{ uri: string; frontmatter: { name: string }; resources: Array<{ uri: string }> }>
      | undefined;
    const rpi = skills?.find((skill) => skill.uri === RPI_SKILL_URI);

    expect(rpi?.frontmatter.name).toBe("mnemonic-rpi-workflow");
    expect(rpi?.resources.map((resource) => resource.uri).sort()).toEqual([
      "skill://mnemonic-rpi-workflow/SKILL.md",
      "skill://mnemonic-rpi-workflow/closeout-templates.md",
    ]);
  });

  it("returns the listed workflow by skill URI", async () => {
    const response = await callLocalMcpMethod(await newVault(), 1, "skills/get", {
      uri: RPI_SKILL_URI,
    });

    expect(response.result?.["skill"]).toMatchObject({
      uri: RPI_SKILL_URI,
      frontmatter: { name: "mnemonic-rpi-workflow" },
    });
  });

  it("serves skill files byte-for-byte from the bundled folder", async () => {
    const uri = "skill://mnemonic-rpi-workflow/closeout-templates.md";
    const response = await callLocalMcpMethod(await newVault(), 1, "resources/read", { uri });

    const contents = response.result?.["contents"] as Array<{ uri: string; text?: string }>;
    const expected = await readFile(
      path.join(bundledSkillsDir, "mnemonic-rpi-workflow", "closeout-templates.md"),
      "utf8",
    );

    expect(contents).toEqual([expect.objectContaining({ uri, text: expected })]);
  });
});
