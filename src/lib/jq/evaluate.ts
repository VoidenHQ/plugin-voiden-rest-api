/**
 * Runs a jq filter on a response body. Used inside the worker (worker.ts), and directly by tests.
 */
import { parse } from "lossless-json";

/** More results than this can't be turned into assertions or variables at once. */
export const MAX_FIELDS = 50;

export type FieldPath = (string | number)[];

/** The place in the response one result was taken from. */
export interface ResultField {
  path: FieldPath;
  type: string;
  /** As text. Null for objects, arrays and null. */
  value: string | null;
}

export interface FilterResult {
  /** The results as jq prints them. Absent when the filter failed. */
  output?: string;
  error?: string;
  /** Absent when the results were computed rather than picked. Holds at most MAX_FIELDS + 1. */
  fields?: ResultField[];
}

interface Jq {
  raw(input: string, query: string, flags?: string[]): { stdout: string; stderr: string; exitCode: number };
}

/** Lists each result's path (a negative index becomes the real one), its type and its value. */
const fieldsQuery = (filter: string) => `. as $root
| [limit(${MAX_FIELDS + 1}; path(${filter}
))]
| map(
    reduce .[] as $key ({ value: $root, path: [] };
      (if ($key | type) == "number" and $key < 0 and (.value | type) == "array" then $key + (.value | length) else $key end) as $k
      | { value: (.value | getpath([$k])), path: (.path + [$k]) })
    | .type = (.value | type)
    | if .type == "object" or .type == "array" then .value = null else . end
  )`;

export function evaluateFilter(jq: Jq, body: string, filter: string): FilterResult {
  // jq would read a leading dash as a command line option.
  const query = filter.startsWith("-") ? ` ${filter}` : filter;
  const { stdout, stderr, exitCode } = jq.raw(body, query);
  if (exitCode !== 0) return { error: readableError(stderr, filter) };

  const found = jq.raw(body, fieldsQuery(query), ["-c"]);
  // More than one line: the body holds several JSON documents, which a field path can't tell apart.
  if (found.exitCode !== 0 || found.stdout.trim().includes("\n")) return { output: stdout };
  const fields = parse(found.stdout) as { path: unknown[]; type: string; value: unknown }[];
  // A slice such as .items[0:2] is an object in the path. No field can be written for it.
  const picked = fields.map(({ path, type, value }) => ({ path: path.map(toKey), type, value: toText(value, type) }));
  if (picked.some(({ path }) => path.includes(undefined))) return { output: stdout };
  return { output: stdout, fields: picked as ResultField[] };
}

function toKey(key: unknown): string | number | undefined {
  if (typeof key === "string") return key;
  const index = Number(String(key));
  return Number.isInteger(index) && index >= 0 ? index : undefined;
}

/** Numbers become what JavaScript reads, so 1.10 is 1.1. An integer it would round keeps its digits. */
function toText(value: unknown, type: string): string | null {
  if (value === null) return null;
  const text = String(value);
  return type === "number" && !isRoundedInteger(text) ? String(Number(text)) : text;
}

export const isRoundedInteger = (text: string) => /^-?\d+$/.test(text) && !Number.isSafeInteger(Number(text));

function readableError(stderr: string, filter: string): string {
  if (/^\$\s*(\.|\[|$)/.test(filter)) return jsonPathHint(filter);
  const text = stderr.trim();
  if (/jq: parse error/.test(text)) return "The response is not valid JSON";
  const line = text.split("\n")[0];
  const column = /, column (\d+):?$/.exec(line)?.[1];
  const message = line
    .replace(/^jq: error( \(at [^)]*\))?:\s*/, "")
    .replace(/ at <top-level>, line \d+, column \d+:?$/, "")
    .replace(/^syntax error, /, "Syntax error: ");
  const short = message.length > 200 ? `${message.slice(0, 200)}…` : message;
  return `${short || "The filter failed"}${column ? ` (column ${column})` : ""}`;
}

function jsonPathHint(filter: string): string {
  const path = filter.slice(1).trim();
  // Recursive search and JSONPath conditions have no direct translation.
  if (path.includes("..") || /[?@(]/.test(path)) return "This box uses jq, not JSONPath. Try .items[].id";
  const translated = path
    .replace(/\[\*\]|\.\*/g, "[]")
    .replace(/\['([^']*)'\]/g, '["$1"]')
    .replace(/^(\[|$)/, ".$1");
  return `This box uses jq, not JSONPath. Try ${translated}`;
}
