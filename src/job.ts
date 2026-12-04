/**
 * Launcher for a background job.
 *
 *   bun job.ts <jobDir> <command...>
 *
 * It exists for one reason: nothing inside a `code` call can wait for a long
 * command, because the worker that call runs in is terminated when the call ends.
 * This process is started with `setsid`, in its own session, so it outlives both
 * the worker and the server, and it writes the exit status to a file. That file
 * is the job's whole state, which is why any later call can read it.
 */
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [dir, ...argv] = process.argv.slice(2);
if (!dir || !argv.length) {
  process.exit(2);
}

const meta = JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8")) as {
  started?: number;
};
const started = meta.started ?? Date.now();
const outFile = path.join(dir, "out");
const statusFile = path.join(dir, "status");
const fd = openSync(outFile, "a");

try {
  const proc = Bun.spawn({
    cmd: argv,
    stdin: "ignore",
    stdout: fd,
    stderr: fd,
  });
  const code = await proc.exited;
  writeFileSync(statusFile, JSON.stringify({ code, ms: Date.now() - started }));
} catch (error) {
  // A missing program must be readable as a result, not as a job that never
  // finishes: `run` reports the same case as exit 127.
  const message = (error as { message?: string }).message ?? String(error);
  writeFileSync(outFile, `failed to execute ${argv[0]}: ${message}\n`);
  writeFileSync(statusFile, JSON.stringify({ code: 127, ms: Date.now() - started }));
} finally {
  closeSync(fd);
}
