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

await expectThrow("rejects script outside scripts/", () => runSkillScript("withfiles", "outside/evil.sh"), "ESCAPES_ROOT");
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
