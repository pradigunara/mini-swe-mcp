/**
 * Direct behavioral test of the tool layer, without MCP transport.
 *
 * ROOT is read when workspace.ts loads, so the env var is set before any import
 * of the tool modules.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

const ROOT = "/tmp/mcpws-ts";
process.env.MINI_SWE_MCP_ROOT = ROOT;

rmSync(ROOT, { recursive: true, force: true });
mkdirSync(`${ROOT}/sub`, { recursive: true });
writeFileSync(`${ROOT}/notes.txt`, "alpha\nbeta\ngamma\nbeta\n");
writeFileSync(`${ROOT}/sub/app.ts`, "const x = 1;\nconsole.log(x);\n");
symlinkSync("/etc/passwd", `${ROOT}/escape_link`);

const { runBash } = await import("../src/bash.ts");
const { editFile, glob, grep, listDir, readFile, writeFile } = await import("../src/tools.ts");
const { runCode, formatCodeResult } = await import("../src/sandbox.ts");
const { ToolError, configureRoot } = await import("../src/workspace.ts");

configureRoot(ROOT);

let failures = 0;
function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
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

console.log("\n== bash: no shell ==");
const echo = await runBash("echo hello");
check("runs a single command", echo.code === 0 && echo.output.includes("hello"), echo.output);
check("reports argv", echo.argv.join(" ") === "echo hello", JSON.stringify(echo.argv));

const quoted = await runBash('printf %s "a b"');
check("tokenizes quoted arguments", quoted.output.trim() === "a b", JSON.stringify(quoted.output));

// The whole point of dropping the shell: these are rejected as argv, not parsed.
await expectThrow("rejects semicolon chaining", () => runBash("echo hi; sudo id"), "BAD_ARGUMENT");
await expectThrow("rejects && chaining", () => runBash("echo hi && id"), "BAD_ARGUMENT");
await expectThrow("rejects pipes", () => runBash("ls | head"), "BAD_ARGUMENT");
await expectThrow("rejects redirects", () => runBash("echo x > out.txt"), "BAD_ARGUMENT");
await expectThrow("rejects command substitution", () => runBash("echo $(id -un)"), "BAD_ARGUMENT");
await expectThrow("rejects backticks", () => runBash("echo `id -un`"), "BAD_ARGUMENT");
await expectThrow("rejects glob expansion", () => runBash("ls *.txt"), "BAD_ARGUMENT");

await expectThrow("blocks sudo as argv[0]", () => runBash("sudo id"), "BLOCKED");
await expectThrow("blocks shell re-entry", () => runBash("sh -c id"), "BLOCKED");
await expectThrow("blocks env wrapper", () => runBash("env FOO=1 id"), "BLOCKED");
await expectThrow("blocks find -exec", () => runBash("find . -name x -exec id ;"), "BAD_ARGUMENT");
await expectThrow("blocks dd to raw disk", () => runBash("dd if=/dev/zero of=/dev/sda"), "BLOCKED");
await expectThrow("rejects cwd escape", () => runBash("ls", { cwd: "/etc" }), "ESCAPES_ROOT");

const allowed = await runBash("rm -rf sub");
check("allows ordinary rm -rf", allowed.code === 0, allowed.output);
mkdirSync(`${ROOT}/sub`, { recursive: true });
writeFileSync(`${ROOT}/sub/app.ts`, "const x = 1;\nconsole.log(x);\n");

const timed = await runBash("sleep 100", { timeout: 1 });
check("kills on timeout", timed.timedOut && timed.ms < 4000, `ms=${timed.ms}`);

const missing = await runBash("definitely-not-a-real-binary-xyz");
check("reports a missing binary", missing.code === 127, `${missing.code} ${missing.output}`);

console.log("\n== file tools ==");
const read = readFile("notes.txt", { offset: 2, limit: 2 });
check("reads a line range", read.content.includes("beta") && read.startLine === 2, read.content);

await expectThrow("rejects ../ escape", () => readFile("../../etc/passwd"), "ESCAPES_ROOT");
await expectThrow("rejects symlink escape (read)", () => readFile("escape_link"), "ESCAPES_ROOT");
await expectThrow("rejects symlink escape (write)", () => writeFile("escape_link", "pwned"), "ESCAPES_ROOT");
await expectThrow("rejects missing file", () => readFile("nope.txt"), "NOT_FOUND");

const written = writeFile("deep/new/thing.txt", "created");
check("creates parent dirs", written.bytes === 7, JSON.stringify(written));

await expectThrow("edit rejects missing match", () => editFile("notes.txt", "zzz", "yyy"), "NO_MATCH");
await expectThrow("edit rejects ambiguous match", () => editFile("notes.txt", "beta", "BETA"), "AMBIGUOUS_MATCH");

const edited = editFile("notes.txt", "alpha", "ALPHA");
check("edit replaces unique match", edited.replaced === 1);
const all = editFile("notes.txt", "beta", "BETA", { replaceAll: true });
check("edit replaces all", all.replaced === 2, `replaced=${all.replaced}`);

const listed = listDir(".");
check("lists dirs first", listed.entries[0]?.type === "dir", JSON.stringify(listed.entries[0]));
const matched = glob("**/*.txt");
check("globs recursively", matched.some((p) => p.includes("deep/new/thing.txt")), JSON.stringify(matched));

const hits = grep("console\\.log", {});
check("greps across subdirs", hits.some((h) => h.file.includes("sub/app.ts")), JSON.stringify(hits));
const fixedHits = grep("console.log(x)", { fixed: true });
check("greps literally when fixed", fixedHits.length === 1, JSON.stringify(fixedHits));

console.log("\n== code sandbox ==");
const composed = await runCode(`
  const files = tools.glob("**/*.txt");
  const results = [];
  for (const f of files) {
    try {
      const { content } = tools.readFile(f, { limit: 1 });
      results.push({ f, first: content.trim() });
    } catch (e) {
      results.push({ f, error: e.code });
    }
  }
  return results;
`);
check("composes tool calls", composed.ok && Array.isArray(composed.result) && (composed.result as unknown[]).length >= 2, formatCodeResult(composed));

const caught = await runCode(`
  try { tools.readFile("../../etc/passwd"); return "not blocked"; }
  catch (e) { return e.code; }
`);
check("surfaces typed error codes", caught.ok && caught.result === "ESCAPES_ROOT", JSON.stringify(caught.result));

const logged = await runCode(`console.log("visible", 42); return "done";`);
check("captures console output", logged.ok && logged.logs.some((l) => l.includes("visible 42")), JSON.stringify(logged.logs));

const loop = await runCode("while (true) {}", 1);
check("terminates runaway loop", loop.timedOut && loop.ms < 4000, `ms=${loop.ms}`);

const thrown = await runCode(`throw new Error("boom");`);
check("reports thrown errors", !thrown.ok && thrown.error?.message === "boom", JSON.stringify(thrown.error));

const escaped = await runCode(`
  const { execSync } = await import("node:child_process");
  return execSync("id -un").toString().trim();
`);
check("documents that sandbox is not a boundary", escaped.ok, "worker has host access by design");

console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
