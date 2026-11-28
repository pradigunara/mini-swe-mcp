/**
 * Result encoding tests.
 *
 * The point of these is that the choice is measured, not assumed: TOON must win
 * on uniform tabular data, JSON must win on irregular nesting, and the chosen
 * encoding must always round-trip.
 */
import { decode } from "@toon-format/toon";

import { renderResult } from "../src/serialize.ts";

let failures = 0;
function check(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

const pct = (from: number, to: number) => `${(((from - to) / from) * 100).toFixed(0)}%`;
const pretty = (v: unknown) => JSON.stringify(v, null, 2);
const compact = (v: unknown) => JSON.stringify(v);

console.log("\n== shape: grep hits (uniform array of flat objects) ==");
const hits = [
  { file: "src/server.ts", line: 41, text: "server.registerTool(" },
  { file: "src/command.ts", line: 12, text: "export const DEFAULT_TIMEOUT = 120;" },
  { file: "src/tools.ts", line: 88, text: "export function grep(" },
  { file: "tests/unit.ts", line: 95, text: "const hits = grep(" },
];
const hitsOut = renderResult(hits);
check("chooses toon", hitsOut.format === "toon", hitsOut.format);
check("beats pretty json", hitsOut.text.length < pretty(hits).length);
check("beats compact json", hitsOut.text.length < compact(hits).length);
check(
  "round-trips",
  JSON.stringify(decode(hitsOut.text)) === JSON.stringify(hits),
  hitsOut.text,
);
console.log(
  `       pretty=${pretty(hits).length} compact=${compact(hits).length} toon=${hitsOut.text.length} ` +
    `(saved ${pct(pretty(hits).length, hitsOut.text.length)} vs pretty, ${pct(compact(hits).length, hitsOut.text.length)} vs compact)`,
);

console.log("\n== shape: irregular nested (toon is worse) ==");
const nested = { a: { b: { c: [1, 2, { d: 3 }] } }, e: null };
const nestedOut = renderResult(nested);
check("falls back to json", nestedOut.format === "json", nestedOut.format);
check("never larger than compact json", nestedOut.text.length <= compact(nested).length);
check("matches compact json exactly", nestedOut.text === compact(nested));
console.log(
  `       compact=${compact(nested).length} toon=${nestedOut.rejectedLength} -> json chosen (toon was ${(
    ((nestedOut.rejectedLength - compact(nested).length) / compact(nested).length) * 100
  ).toFixed(0)}% larger)`,
);

console.log("\n== shape: string array ==");
const files = ["src/api.ts", "src/command.ts", "src/sandbox.ts", "src/server.ts"];
const filesOut = renderResult(files);
check("chooses toon", filesOut.format === "toon", filesOut.format);
check("round-trips", JSON.stringify(decode(filesOut.text)) === JSON.stringify(files));

console.log("\n== shape: readFile result (nested, tie-ish) ==");
const read = { path: "notes.txt", startLine: 1, content: "     1\talpha\n     2\tbeta", totalLines: 2 };
const readOut = renderResult(read);
check("never larger than compact json", readOut.text.length <= compact(read).length);
check("round-trips", JSON.stringify(decode(readOut.text)) === JSON.stringify(read) || readOut.format === "json");

console.log("\n== scalars pass through untouched ==");
check("string is not encoded", renderResult("plain text").text === "plain text");
check("string reports text format", renderResult("plain text").format === "text");
check("null renders as null", renderResult(null).text === "null");
check("undefined renders as null", renderResult(undefined).text === "null");
check("number renders as text", renderResult(42).text === "42");

console.log("\n== unencodable values fall back ==");
const cyclic: Record<string, unknown> = { name: "loop" };
cyclic.self = cyclic;
const cyclicOut = renderResult(cyclic);
check("cyclic value does not throw", typeof cyclicOut.text === "string");

console.log(`\n${failures === 0 ? "SERIALIZE TESTS PASSED" : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
