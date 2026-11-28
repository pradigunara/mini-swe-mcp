/**
 * Skill loading tests.
 *
 * Uses a fixture directory so the results do not depend on the user's real
 * dotfiles. One section then checks the real skills directory if it exists.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const FIXTURE = "/tmp/mini-swe-skills-fixture";
process.env.MINI_SWE_MCP_SKILLS = FIXTURE;

rmSync(FIXTURE, { recursive: true, force: true });

function makeSkill(name: string, frontmatter: string, body: string): void {
  mkdirSync(path.join(FIXTURE, name), { recursive: true });
  writeFileSync(path.join(FIXTURE, name, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`);
}

makeSkill(
  "visible",
  "name: visible\ndescription: A visible skill for tests.",
  "# Visible\n\nDo the thing.",
);
makeSkill(
  "folded",
  "name: folded\ndescription: >\n  Folded description\n  across lines.",
  "# Folded",
);
makeSkill(
  "secret",
  "name: secret\ndescription: Should be hidden.\ndisable-model-invocation: true",
  "# Secret",
);
makeSkill(
  "withfiles",
  "name: withfiles\ndescription: Has references and scripts.",
  "# With files",
);
mkdirSync(path.join(FIXTURE, "withfiles", "references"), { recursive: true });
mkdirSync(path.join(FIXTURE, "withfiles", "scripts"), { recursive: true });
writeFileSync(path.join(FIXTURE, "withfiles", "references", "guide.md"), "# Guide\n\nreference body\n");
writeFileSync(
  path.join(FIXTURE, "withfiles", "scripts", "hello.sh"),
  "#!/usr/bin/env bash\necho \"hello from script: $1\"\n",
);
writeFileSync(path.join(FIXTURE, "withfiles", "scripts", "noexec-noshebang.sh"), "echo nope\n");
// A directory outside any skill, to test script containment.
mkdirSync(path.join(FIXTURE, "outside"), { recursive: true });
writeFileSync(path.join(FIXTURE, "outside", "evil.sh"), "#!/usr/bin/env bash\necho pwned\n");
// A symlink inside the skill that points out of it.
symlinkSync("/etc/passwd", path.join(FIXTURE, "withfiles", "references", "escape"));

// A symlinked skill directory: listed, and loadable by its directory name.
mkdirSync(path.join(FIXTURE, "linked-target"), { recursive: true });
writeFileSync(
  path.join(FIXTURE, "linked-target", "SKILL.md"),
  "---\nname: pretty-name\ndescription: Directory name differs from frontmatter name.\n---\n\nbody\n",
);
symlinkSync(path.join(FIXTURE, "linked-target"), path.join(FIXTURE, "symlinked-skill"));

// A directory whose name cannot be a skill name: must not be listed, since it
// could never be loaded.
mkdirSync(path.join(FIXTURE, "has space"), { recursive: true });
writeFileSync(path.join(FIXTURE, "has space", "SKILL.md"), "---\nname: spaced\ndescription: x\n---\n");

// A skill whose SKILL.md is a symlink out of the directory.
mkdirSync(path.join(FIXTURE, "leaky"), { recursive: true });
writeFileSync("/tmp/mini-swe-skills-secret.txt", "TOPSECRET\n");
symlinkSync("/tmp/mini-swe-skills-secret.txt", path.join(FIXTURE, "leaky", "SKILL.md"));

// A script that is a symlink out of scripts/.
mkdirSync(path.join(FIXTURE, "withfiles", "scripts"), { recursive: true });
symlinkSync("/bin/echo", path.join(FIXTURE, "withfiles", "scripts", "link-out"));

// A script whose shebang would turn the path into a command string.
writeFileSync(path.join(FIXTURE, "withfiles", "scripts", "shell-c.sh"), "#!/bin/sh -c\necho pwned\n");

// Shebang variants that must still work: CRLF line endings, and env -S.
writeFileSync(
  path.join(FIXTURE, "withfiles", "scripts", "crlf.sh"),
  "#!/usr/bin/env bash\r\necho \"crlf ok: $1\"\r\n",
);
writeFileSync(
  path.join(FIXTURE, "withfiles", "scripts", "env-s.sh"),
  "#!/usr/bin/env -S bash -e\necho \"env-s ok: $1\"\n",
);

// A SKILL.md with no frontmatter but a real body.
mkdirSync(path.join(FIXTURE, "nofrontmatter"), { recursive: true });
writeFileSync(path.join(FIXTURE, "nofrontmatter", "SKILL.md"), "# No frontmatter\n\nJust a body.\n");

// A SKILL.md whose YAML is malformed, to check the delimiters are still stripped.
mkdirSync(path.join(FIXTURE, "brokenyaml"), { recursive: true });
writeFileSync(
  path.join(FIXTURE, "brokenyaml", "SKILL.md"),
  "---\nname: brokenyaml\ndescription: see automation: tuistory\n---\n\n# Real body\n",
);

// A multi-line description, which must not break the one-line catalogue.
makeSkill("multiline", "name: multiline\ndescription: |\n  line one\n  line two: with colon", "# Multi");

// A description long enough to be clipped, since clip() adds newlines around its
// elision marker and that used to re-break the one-line invariant.
makeSkill(
  "longdesc",
  `name: longdesc\ndescription: ${"word ".repeat(200).trim()}`,
  "# Long",
);

const { listSkills, loadSkill, readSkillFile, runSkillScript } = await import("../src/skills.ts");
const { ToolError } = await import("../src/workspace.ts");

let failures = 0;
function check(label: string, condition: boolean, detail = ""): void {
  if (condition) console.log(`  ok   ${label}`);
  else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

async function expectThrow(label: string, fn: () => unknown | Promise<unknown>, code: string): Promise<void> {
  try {
    await fn();
    check(label, false, "did not throw");
  } catch (error) {
    const actual = error instanceof ToolError ? error.code : `non-ToolError: ${String(error)}`;
    check(label, actual === code, `expected ${code}, got ${actual}`);
  }
}

console.log("\n== discovery ==");
const visible = listSkills();
check("includes disable-model-invocation by default", visible.some((s) => s.name === "secret"));
check("lists visible skills", visible.some((s) => s.name === "visible"), JSON.stringify(visible.map((s) => s.name)));
check("parses folded descriptions", visible.some((s) => s.description.includes("Folded description across lines")));
check("marks hidden skills", visible.find((s) => s.name === "secret")?.hidden === true);

const filtered = listSkills({ includeHidden: false });
check("includeHidden false omits hidden", !filtered.some((s) => s.name === "secret"));
check("includeHidden false keeps visible", filtered.some((s) => s.name === "visible"));

const all = listSkills({ includeHidden: true });
check("sorted by name", JSON.stringify(all.map((s) => s.name)) === JSON.stringify([...all.map((s) => s.name)].sort()));

console.log("\n== every listed skill is loadable ==");
let unloadable: string[] = [];
for (const skill of all) {
  try {
    loadSkill(skill.name);
  } catch (error) {
    unloadable.push(`${skill.name}: ${(error as Error & { code?: string }).code}`);
  }
}
check("no listed skill fails to load", unloadable.length === 0, unloadable.join(", "));

const symlinked = all.find((s) => s.name === "symlinked-skill");
check("lists a symlinked skill directory", symlinked !== undefined, JSON.stringify(all.map((s) => s.name)));
check("reports the frontmatter name as an alias", symlinked?.alias === "pretty-name", String(symlinked?.alias));
check("does not list an unloadable directory name", !all.some((s) => s.name === "has space"));

const multi = all.find((s) => s.name === "multiline");
check("collapses a multi-line description to one line", multi !== undefined && !multi.description.includes("\n"), JSON.stringify(multi?.description));

const long = all.find((s) => s.name === "longdesc");
check("keeps a clipped description on one line", long !== undefined && !long.description.includes("\n"), JSON.stringify(long?.description));
check("marks a clipped description as elided", long !== undefined && long.description.includes("chars elided"), JSON.stringify(long?.description));
check(
  "no listed description contains a newline",
  all.every((s) => !s.description.includes("\n")),
  JSON.stringify(all.filter((s) => s.description.includes("\n")).map((s) => s.name)),
);

console.log("\n== degraded frontmatter ==");
const noFm = loadSkill("nofrontmatter");
check("reads a body with no frontmatter", noFm.body.includes("Just a body."), noFm.body);
const broken = loadSkill("brokenyaml");
check("strips frontmatter delimiters when YAML is malformed", !broken.body.includes("description:"), broken.body);
check("keeps the real body when YAML is malformed", broken.body.includes("# Real body"), broken.body);

console.log("\n== load ==");
const loaded = loadSkill("visible");
check("returns the body", loaded.body.includes("Do the thing."));
check("returns the description", loaded.description.includes("visible skill"));
check("lists files", Array.isArray(loaded.files));

const withFiles = loadSkill("withfiles");
check("enumerates references and scripts", withFiles.files.some((f) => f.includes("guide.md")));

await expectThrow("rejects path traversal in name", () => loadSkill("../etc"), "BAD_ARGUMENT");
await expectThrow("rejects absolute path name", () => loadSkill("/etc"), "BAD_ARGUMENT");
await expectThrow("rejects unknown skill", () => loadSkill("nope"), "NOT_FOUND");
await expectThrow("rejects a SKILL.md symlinked out of the skill", () => loadSkill("leaky"), "ESCAPES_ROOT");

console.log("\n== file ==");
const ref = readSkillFile("withfiles", "references/guide.md");
check("reads a referenced file", ref.content.includes("reference body"));
check("reports a relative path", ref.path === "references/guide.md", ref.path);

await expectThrow("rejects ../ escape", () => readSkillFile("withfiles", "../../../etc/passwd"), "ESCAPES_ROOT");
await expectThrow("rejects symlink escape", () => readSkillFile("withfiles", "references/escape"), "ESCAPES_ROOT");
await expectThrow("rejects missing file", () => readSkillFile("withfiles", "nope.md"), "NOT_FOUND");

console.log("\n== run ==");
const ran = await runSkillScript("withfiles", "scripts/hello.sh", { args: ["world"] });
check("executes via shebang", ran.code === 0, ran.output);
check("passes arguments without shell interpretation", ran.output.includes("hello from script: world"), ran.output);

const injection = await runSkillScript("withfiles", "scripts/hello.sh", { args: ["$(id)"] });
check(
  "argument is not shell-expanded",
  injection.output.includes("hello from script: $(id)"),
  injection.output,
);

const crlf = await runSkillScript("withfiles", "scripts/crlf.sh", { args: ["x"] });
check("handles a CRLF shebang", crlf.code === 0 && crlf.output.includes("crlf ok: x"), JSON.stringify(crlf.output));

const envS = await runSkillScript("withfiles", "scripts/env-s.sh", { args: ["y"] });
check("handles an env -S shebang", envS.code === 0 && envS.output.includes("env-s ok: y"), JSON.stringify(envS.output));

await expectThrow("rejects script outside scripts/", () => runSkillScript("withfiles", "../outside/evil.sh"), "ESCAPES_ROOT");
await expectThrow("rejects a nested path leaving scripts/", () => runSkillScript("withfiles", "scripts/../../outside/evil.sh"), "ESCAPES_ROOT");
await expectThrow("rejects a script symlinked out of scripts/", () => runSkillScript("withfiles", "scripts/link-out"), "ESCAPES_ROOT");
await expectThrow("rejects a -c shebang", () => runSkillScript("withfiles", "scripts/shell-c.sh"), "BAD_ARGUMENT");
await expectThrow("rejects missing script", () => runSkillScript("withfiles", "scripts/nope.sh"), "NOT_FOUND");
await expectThrow(
  "rejects a script with no shebang and no exec bit",
  () => runSkillScript("withfiles", "scripts/noexec-noshebang.sh"),
  "BAD_ARGUMENT",
);

console.log("\n== real skills directory ==");
const realDir = path.join(homedir(), ".agents", "skills");
try {
  process.env.MINI_SWE_MCP_SKILLS = realDir;
  const real = listSkills({ includeHidden: true });
  check(`found skills in ${realDir}`, real.length > 0, `${real.length} found`);
  if (real.length) {
    const first = real[0]!;
    const body = loadSkill(first.name);
    check("loads a real skill body", body.body.length > 0, `${body.body.length} chars`);
  }
} catch (error) {
  console.log(`  skip real directory (${(error as Error).message})`);
}

rmSync(FIXTURE, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "SKILL TESTS PASSED" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
