import { renderResult } from "./serialize.ts";
import { ToolError, clip, workspaceRoot } from "./workspace.ts";

export const DEFAULT_CODE_TIMEOUT = 60;
export const MAX_CODE_TIMEOUT = 300;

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
        error: { code: "TIMEOUT", message: `code timed out after ${timeoutMs / 1000}s` },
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

    worker.postMessage({ code, root: workspaceRoot() });
  });
}

export function formatCodeResult(result: CodeResult): string {
  const parts: string[] = [];
  parts.push(`ok=${result.ok} ms=${result.ms}${result.timedOut ? " timed_out=true" : ""}`);

  if (result.logs.length) {
    parts.push(`--- logs ---\n${result.logs.join("\n")}`);
  }
  if (result.ok) {
    const rendered = renderResult(result.result);
    // A structured result frames itself with `<code_return format="...">`, so it
    // needs no header here. Plain text has no frame, so it keeps a short label.
    if (rendered.format === "text") {
      parts.push(`--- result ---\n${clip(rendered.text)}`);
    } else if (rendered.framed) {
      parts.push(clip(rendered.text));
    } else {
      // Unframed because the value would have closed the frame early.
      parts.push(`--- result ${rendered.format} ---\n${clip(rendered.text)}`);
    }
  } else if (result.error) {
    const code = result.error.code ? `${result.error.code}: ` : "";
    parts.push(`--- error ---\n${code}${result.error.message}`);
    if (result.error.stack && !result.error.code) parts.push(result.error.stack.split("\n").slice(1, 4).join("\n"));
  }
  return parts.join("\n");
}
