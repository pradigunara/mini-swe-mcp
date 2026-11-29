/**
 * Sandbox worker. Runs caller-supplied JavaScript with the tool API in scope.
 *
 * This is a separate worker rather than the server's main thread for one reason:
 * a runaway loop can be terminated from the parent. It is NOT a security
 * boundary. Code here has the same filesystem and process access as `run`.
 */
import { createApi } from "./api.ts";
import { configureEvents } from "./events.ts";
import { configureRoot } from "./workspace.ts";

const MAX_LOG_CHARS = 20_000;

type Outbound =
  | { ok: true; result: unknown; logs: string[] }
  | { ok: false; error: { code?: string; message: string; stack?: string }; logs: string[] };

const logs: string[] = [];
let logChars = 0;

function record(args: unknown[]): void {
  if (logChars >= MAX_LOG_CHARS) return;
  const line = args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(" ");
  logChars += line.length;
  logs.push(line);
}

// Capture console output so the caller sees it in the tool result instead of
// losing it to the worker's stderr.
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  console[level] = (...args: unknown[]) => {
    record(level === "log" ? args : [`[${level}]`, ...args]);
  };
}

/** Make a return value safe to structured-clone; fall back to a string form. */
function safeValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

type Inbound = { code: string; root: string; budgetMs?: number; eventLog?: string };

/** Worker scope, typed locally so we do not need the DOM lib. */
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<Inbound>) => void) | null;
  postMessage: (message: Outbound) => void;
};

scope.onmessage = async (event: MessageEvent<Inbound>) => {
  const code = event.data?.code ?? "";
  // A worker does not see env mutations from the parent, so the root arrives here.
  if (event.data?.root) configureRoot(event.data.root);
  // Same reason for the event log: it is passed explicitly rather than read from
  // the environment, so the worker cannot disagree with the parent about it.
  configureEvents(event.data?.eventLog);
  // Seconds left in the outer `code` budget, so `run` cannot outlive it.
  // One second is held back so the command is killed and reported as a run
  // timeout, rather than racing the worker kill and losing to a generic error.
  const deadline = Date.now() + (event.data?.budgetMs ?? 0);
  const remainingSeconds = () => Math.max(1, Math.ceil((deadline - Date.now()) / 1000) - 1);
  const api = createApi(remainingSeconds);

  try {
    // `run` is bound as a bare global as well as tools.run, so a one-liner does
    // not need the prefix: `return run("git status")`.
    const fn = new AsyncFunction("tools", "run", code);
    const result = await fn(api, api.run);
    scope.postMessage({ ok: true, result: safeValue(result), logs });
  } catch (error) {
    const err = error as { code?: string; message?: string; stack?: string };
    scope.postMessage({
      ok: false,
      error: { code: err?.code, message: err?.message ?? String(error), stack: err?.stack },
      logs,
    });
  }
};
