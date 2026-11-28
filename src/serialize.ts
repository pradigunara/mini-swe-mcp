import { encode } from "@toon-format/toon";

export type ResultFormat = "text" | "json" | "toon";

export type Rendered = {
  text: string;
  format: ResultFormat;
  /** Length of the encoding that was rejected, for tests and diagnostics. */
  rejectedLength: number;
};

/**
 * Strings at least this long, containing a newline, are lifted out of the
 * structured encoding and appended as literal text.
 *
 * A newline inside a JSON or TOON string is escaped as `\n`, so it costs two
 * characters instead of one and the reader sees `\n` rather than a line break.
 * On a 400-line file that is 400 characters spent on line breaks alone, and the
 * text stops being scannable. Lifting it keeps one character per newline.
 */
const BLOCK_MIN_CHARS = 200;

/**
 * Reference marker. The doubled `@` is deliberate: a single `@1` is ordinary
 * text (an npm scope, a decorator, a diff hunk), so a short string that happened
 * to equal it would be indistinguishable from a reference. `@@1` is rare enough
 * that the two never collide in practice.
 */
const BLOCK_REF = /^@@\d+$/;

type Block = { id: string; text: string };

type Lifted = { shaped: unknown; blocks: Block[]; collision: boolean };

/**
 * Replace liftable strings with a short reference, keeping the encoding
 * single-line so TOON can still choose its tabular form.
 *
 * A short string that already looks like a reference would be ambiguous with a
 * real one, so that case is reported as a collision and the caller falls back to
 * the escaped encoding. Correctness beats the size win on the rare result that
 * trips this.
 */
function liftBlocks(value: unknown): Lifted {
  const blocks: Block[] = [];
  const seen = new WeakSet<object>();
  let collision = false;

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (node.length < BLOCK_MIN_CHARS || !node.includes("\n")) {
        if (BLOCK_REF.test(node)) collision = true;
        return node;
      }
      const id = `@@${blocks.length + 1}`;
      blocks.push({ id, text: node });
      return id;
    }
    if (typeof node !== "object" || node === null) return node;
    if (seen.has(node)) return "[Circular]";
    seen.add(node);
    if (Array.isArray(node)) return node.map(walk);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(node)) out[key] = walk(item);
    return out;
  };

  const shaped = walk(value);
  return { shaped, blocks, collision };
}

/** Append the lifted text, labelled with the reference that points at it. */
function withBlocks(body: string, blocks: Block[]): string {
  if (!blocks.length) return body;
  return `${body}\n\n${blocks.map((block) => `--- ${block.id} ---\n${block.text}`).join("\n\n")}`;
}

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

  const { shaped, blocks, collision } = liftBlocks(value);
  // On a collision, encode the original value escaped rather than risk an
  // ambiguous reference.
  const target = collision ? value : shaped;
  const json = safeJson(target);

  let toon: string;
  try {
    toon = encode(target);
  } catch {
    // A value TOON cannot represent still renders as JSON.
    return { text: withBlocks(json, blocks), format: "json", rejectedLength: 0 };
  }

  if (collision) {
    return toon.length < json.length
      ? { text: toon, format: "toon", rejectedLength: json.length }
      : { text: json, format: "json", rejectedLength: toon.length };
  }

  return toon.length < json.length
    ? { text: withBlocks(toon, blocks), format: "toon", rejectedLength: json.length }
    : { text: withBlocks(json, blocks), format: "json", rejectedLength: toon.length };
}
