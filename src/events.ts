/**
 * Optional JSON-lines telemetry for a supervising UI.
 *
 * Off unless a path is configured, which the gateway does when it runs under
 * `tinyswe-remote launch`. That UI renders a live view of what the agent is
 * doing; without a viewer the events are pointless, so the default is silence.
 *
 * Writes go to a file, never to stdout or stderr. This process speaks MCP over
 * stdio, and a stray line on either stream would corrupt the protocol. A file
 * also survives a crash, which is when the log is most useful.
 *
 * Any failure disables the sink permanently. Telemetry must never break the tool
 * it is describing, so every call here is best-effort and silent.
 */
import { appendFileSync } from "node:fs";

let logPath: string | null = null;
let broken = false;

export function configureEvents(path: string | undefined): void {
  logPath = path && path.trim() ? path : null;
  broken = false;
}

export function emit(event: Record<string, unknown>): void {
  if (logPath === null || broken) return;
  try {
    appendFileSync(logPath, `${JSON.stringify(event)}\n`);
  } catch {
    broken = true;
  }
}
