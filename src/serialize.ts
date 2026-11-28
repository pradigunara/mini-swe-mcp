import { encode } from "@toon-format/toon";

export type ResultFormat = "text" | "json" | "toon";

export type Rendered = {
  text: string;
  format: ResultFormat;
  /** Length of the encoding that was rejected, for tests and diagnostics. */
  rejectedLength: number;
};

/**
 * JSON with cycles replaced by "[Circular]" rather than throwing.
 *
 * A sandbox result is arbitrary caller data, so a self-referential object is
 * ordinary rather than exotic. Throwing here would turn a successful `code` run
 * into a transport-level error.
 */
function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "object" && item !== null) {
        if (seen.has(item)) return "[Circular]";
        seen.add(item);
      }
      return item;
    }) ?? "null"
  );
}

/**
 * Render a tool result as compactly as possible.
 *
 * TOON wins on uniform arrays of flat objects (a list of grep hits, a list of
 * files) because it hoists the keys into one header. It loses on irregular or
 * deeply nested data, where its indentation costs more than JSON's braces. So
 * both encodings are produced and the shorter one wins; on a tie, JSON is kept
 * because it is the format every model reads without thinking.
 *
 * Pretty-printed JSON is never used. It is the most expensive option and the
 * indentation buys a model nothing.
 */
export function renderResult(value: unknown): Rendered {
  if (typeof value === "string") {
    return { text: value, format: "text", rejectedLength: 0 };
  }
  if (value === undefined || value === null) {
    return { text: "null", format: "text", rejectedLength: 0 };
  }
  if (typeof value !== "object") {
    const text = String(value);
    return { text, format: "text", rejectedLength: 0 };
  }

  const json = safeJson(value);

  let toon: string;
  try {
    toon = encode(value);
  } catch {
    // A value TOON cannot represent still renders as JSON.
    return { text: json, format: "json", rejectedLength: 0 };
  }

  return toon.length < json.length
    ? { text: toon, format: "toon", rejectedLength: json.length }
    : { text: json, format: "json", rejectedLength: toon.length };
}
