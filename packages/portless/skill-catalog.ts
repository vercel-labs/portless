import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL_DIRS = ["skills/portless", "skills/oauth"];

/** Define entries that inline every public skill into the build at compile time. */
export function skillCatalogDefines(): Record<string, string> {
  const skills = SKILL_DIRS.map((dir) => {
    const absolute = path.join(ROOT, dir);
    const files = fs
      .readdirSync(absolute, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith("."));
    if (files.length !== 1 || files[0].name !== "SKILL.md" || !files[0].isFile()) {
      const found = files.map((entry) => entry.name).join(", ") || "no files";
      throw new Error(`${dir}: expected only SKILL.md, found ${found}`);
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      fs.readFileSync(path.join(absolute, "SKILL.md"))
    );
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!match) throw new Error(`${dir}: SKILL.md is missing YAML frontmatter`);
    const frontmatter = parse(match[1]);
    if (
      !frontmatter ||
      typeof frontmatter.name !== "string" ||
      typeof frontmatter.description !== "string"
    ) {
      throw new Error(`${dir}: frontmatter needs a name and description`);
    }
    if (frontmatter.name !== path.basename(dir)) {
      throw new Error(`${dir}: frontmatter name must match the directory`);
    }
    return { frontmatter, text };
  });
  return { __PORTLESS_SKILLS__: JSON.stringify(skills) };
}
