import { encode } from "@toon-format/toon";

export type ResultFormat = "text" | "json" | "toon";

export type Rendered = {
  text: string;
  format: ResultFormat;
  /** Length of the encoding that was rejected, for tests and diagnostics. */
  rejectedLength: number;
  /** Whether `text` already carries its own `<code_return>` frame. */
  framed: boolean;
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

/**
 * A line or tag inside lifted text that would pass for a block boundary.
 *
 * `<ref>` is the delimiter a reader looks for, so text containing it could forge
 * a block start or end. The frame is skipped in that case.
 */
const FORGES_REF = /<\/?ref[\s>]/;

/**
 * A closing tag for the outer frame. Neither JSON nor TOON escapes `<`, so a
 * string value containing this would end the frame early. Such a result is
 * returned unframed rather than silently truncated.
 */
const FORGES_FRAME = "</code_return>";

type Block = { id: string; text: string };

type Lifted = { shaped: unknown; blocks: Block[]; refForge: boolean; frameForge: boolean };

/**
 * Replace liftable strings with a short reference, keeping the encoding
 * single-line so TOON can still choose its tabular form.
 *
 * Two things make a result unsafe to frame or lift, and both are reported so the
 * caller can fall back instead of emitting an ambiguous or truncated result:
 * a string that already looks like a reference, and text that would close a tag
 * early. Correctness beats the size win on the rare result that trips either.
 */
function liftBlocks(value: unknown): Lifted {
  const blocks: Block[] = [];
  const seen = new WeakSet<object>();
  let refForge = false;
  let frameForge = false;

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (node.includes(FORGES_FRAME)) frameForge = true;
      if (node.length < BLOCK_MIN_CHARS || !node.includes("\n")) {
        if (BLOCK_REF.test(node)) refForge = true;
        return node;
      }
      if (FORGES_REF.test(node)) refForge = true;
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
  return { shaped, blocks, refForge, frameForge };
}

/**
 * Call metadata for the frame's opening tag, so it does not need its own line.
 *
 * `ok` and `ms` used to sit on a bare `ok=true ms=16` line above the result.
 * Folding them into attributes costs nothing extra and keeps the whole result
 * inside one element.
 */
export type FrameMeta = { ok?: boolean; ms?: number; timedOut?: boolean };

/** Attributes for the opening tag. Values are quoted so the frame is valid XML. */
function tagAttributes(meta: FrameMeta, format: string): string {
  const parts: string[] = [];
  if (meta.ok !== undefined) parts.push(`ok="${meta.ok}"`);
  if (meta.ms !== undefined) parts.push(`ms="${meta.ms}"`);
  if (meta.timedOut) parts.push(`timed_out="true"`);
  parts.push(`format="${format}"`);
  return parts.join(" ");
}

/**
 * Frame the encoded body and append the lifted blocks.
 *
 * The tags are explicit so a reader knows where the encoded part ends and where
 * each block ends. That is the whole reason for the frame: it is what a bare
 * `--- @@1 ---` line cannot express.
 */
function frame(meta: FrameMeta, format: string, body: string, blocks: Block[]): string {
  const framed = `<code_return ${tagAttributes(meta, format)}>\n${body}\n</code_return>`;
  if (!blocks.length) return framed;
  const refs = blocks.map((block) => `<ref id="${block.id}">\n${block.text}\n</ref>`).join("\n");
  return `${framed}\n${refs}`;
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
export function renderResult(value: unknown, meta: FrameMeta = {}): Rendered {
  const textResult = (text: string): Rendered =>
    // A value that would close the frame early is returned bare, since neither
    // JSON nor TOON escapes `<`. Everything else is framed, always.
    text.includes(FORGES_FRAME)
      ? { text, format: "text", rejectedLength: 0, framed: false }
      : { text: frame(meta, "text", text, []), format: "text", rejectedLength: 0, framed: true };

  if (typeof value === "string") return textResult(value);
  if (value === undefined || value === null) return textResult("null");
  if (typeof value !== "object") return textResult(String(value));

  const { shaped, blocks, refForge, frameForge } = liftBlocks(value);
  // Fall back to the escaped encoding rather than emit a reference that could be
  // confused with literal text.
  const target = refForge ? value : shaped;
  const kept = refForge ? [] : blocks;
  const json = safeJson(target);

  let toon: string | undefined;
  try {
    toon = encode(target);
  } catch {
    // A value TOON cannot represent still renders as JSON.
  }

  if (toon !== undefined && toon.length < json.length) {
    return {
      text: frameForge ? toon : frame(meta, "toon", toon, kept),
      format: "toon",
      rejectedLength: json.length,
      framed: !frameForge,
    };
  }

  return {
    text: frameForge ? json : frame(meta, "json", json, kept),
    format: "json",
    rejectedLength: toon?.length ?? 0,
    framed: !frameForge,
  };
}
