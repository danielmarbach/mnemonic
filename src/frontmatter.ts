import matter from "gray-matter";

function rejectJavaScriptFrontmatter(): never {
  throw new Error("JavaScript front matter is not supported");
}

// gray-matter evals `---js` blocks by default; notes come from untrusted git remotes.
export function parseFrontmatter(raw: string): matter.GrayMatterFile<string> {
  return matter(raw, { engines: { javascript: rejectJavaScriptFrontmatter } });
}

export function stringifyFrontmatter(content: string, data: Record<string, unknown>): string {
  // A bare string would be parsed first, hoisting a leading `---` block of the body into `data`.
  return matter.stringify({ content }, data);
}
