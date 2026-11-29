import { DEFAULT_TIMEOUT, MAX_TIMEOUT } from "./command.ts";
import { renderResult } from "./serialize.ts";
import { ToolError, clip, workspaceRoot } from "./workspace.ts";

/**
 * The `code` timeout is the outer envelope for everything the call does, so it
 * shares its default and ceiling with `run`. When the two disagreed, a `run`
 * asking for 300s was still killed by a `code` call capped at 60s.
 */
export const DEFAULT_CODE_TIMEOUT = DEFAULT_TIMEOUT;
export const MAX_CODE_TIMEOUT = MAX_TIMEOUT;

export type CodeResult = {
  ok: boolean;
  result?: unknown;
  logs: string[];
  error?: { code?: string; message: string; stack?: string };
  timedOut: boolean;
  ms: number;
};

function clampTimeout(timeout: number | undefined): number {
  const value = Math.floor(timeout ?? DEFAULT_CODE_TIMEOUT);
  return Math.max(1, Math.min(value, MAX_CODE_TIMEOUT));
}

/**
 * Run caller-supplied JavaScript in a fresh worker and return its result.
 *
 * Each call gets a new worker, so no state leaks between calls. The timeout is
 * enforced by terminating the worker, which interrupts even a tight synchronous
 * loop (verified against Bun 1.4).
 */
export async function runCode(code: string, timeoutSeconds?: number): Promise<CodeResult> {
  if (!code.trim()) throw new ToolError("BAD_ARGUMENT", "code is empty");

  const timeoutMs = clampTimeout(timeoutSeconds) * 1000;
  const started = Date.now();
  const worker = new Worker(new URL("./sandbox-worker.ts", import.meta.url).href);

  return await new Promise<CodeResult>((resolve) => {
    let settled = false;

    const finish = (result: CodeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        logs: [],
        error: {
          code: "TIMEOUT",
          message:
            `code timed out after ${timeoutMs / 1000}s. Raise it with the code tool's timeout ` +
            "argument, or set TINYSWE_MCP_TIMEOUT (and TINYSWE_MCP_MAX_TIMEOUT if it exceeds the cap)",
        },
        timedOut: true,
        ms: Date.now() - started,
      });
    }, timeoutMs);

    worker.onmessage = (event: MessageEvent<Omit<CodeResult, "timedOut" | "ms">>) => {
      finish({ ...event.data, timedOut: false, ms: Date.now() - started });
    };

    worker.onerror = (event: ErrorEvent) => {
      finish({
        ok: false,
        logs: [],
        error: { message: event.message || "worker crashed" },
        timedOut: false,
        ms: Date.now() - started,
      });
    };

    // The budget lets `run` clamp to the time actually left, so an inner timeout
    // can never be larger than the outer one. The event log is passed the same
    // way, since a worker does not observe the parent's environment.
    worker.postMessage({
      code,
      root: workspaceRoot(),
      budgetMs: timeoutMs,
      eventLog: process.env.TINYSWE_EVENT_LOG,
    });
  });
}

export function formatCodeResult(result: CodeResult): string {
  const parts: string[] = [];

  if (result.logs.length) {
    parts.push(`--- logs ---\n${result.logs.join("\n")}`);
  }
  // `ok` and `ms` ride on the frame's opening tag, so the result needs no header
  // line of its own.
  const meta = { ok: result.ok, ms: result.ms, timedOut: result.timedOut };

  if (result.ok) {
    parts.push(clip(renderResult(result.result, meta).text));
  } else if (result.error) {
    const code = result.error.code ? `${result.error.code}: ` : "";
    const stack = result.error.stack && !result.error.code
      ? `\n${result.error.stack.split("\n").slice(1, 4).join("\n")}`
      : "";
    parts.push(clip(renderResult(`${code}${result.error.message}${stack}`, meta).text));
  }
  return parts.join("\n");
}
