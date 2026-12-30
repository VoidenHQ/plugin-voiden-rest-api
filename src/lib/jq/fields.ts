/**
 * Writes the place a filtered value came from the way the assertions table and the
 * runtime-variables block spell it. Neither can write every key, so these return null
 * instead of a path that would read a different value, or none.
 */
import { isRoundedInteger, type FieldPath, type ResultField } from "./evaluate";

const isIdentifier = (key: string) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key);

/** `body.items[0].id`, for the assertions table's Field column. */
export function assertionField(path: FieldPath): string | null {
  let field = "body";
  for (const key of path) {
    if (typeof key === "number") field += `[${key}]`;
    else if (isIdentifier(key)) field += `.${key}`;
    // The engine splits on dots and brackets even inside quotes, and reads digits as an index.
    else if (key === "" || /[.[\]"'\n]|\{\{|^\d+$/.test(key)) return null;
    else field += `["${key}"]`;
  }
  return field;
}

/** `{{$res.body.items[0].id}}`, for the runtime-variables block's Value column. */
export function captureExpression({ path, type }: ResultField): string | null {
  // A body that is only a string is captured with its quotes.
  if (path.length === 0 && type === "string") return null;
  let expression = "$res.body";
  let afterIndex = false;
  for (const key of path) {
    if (typeof key === "number") {
      // Only one index per name is understood: `rows[0][1]` is not.
      if (afterIndex) return null;
      expression += `[${key}]`;
      afterIndex = true;
    } else {
      if (key === "" || key !== key.trim() || /[.[\]{}\n]/.test(key)) return null;
      expression += `.${key}`;
      afterIndex = false;
    }
  }
  return `{{${expression}}}`;
}

export interface AssertionRow {
  field: string;
  operator: string;
  expected: string;
}

export function assertionFor({ path, type, value }: ResultField): AssertionRow | null {
  const field = assertionField(path);
  if (!field) return null;
  if (type === "null") return { field, operator: "is-null", expected: "" };
  if (value === "") return { field, operator: "is-empty", expected: "" };
  // A table cell can't hold outer spaces or line breaks, and {{ }} would be read as a variable.
  const fitsCell = value !== null && value === value.trim() && !/[\r\n]|\{\{/.test(value);
  // The assertion engine rounds a very long id, so it would never equal its own digits.
  const comparable = fitsCell && !(type === "number" && isRoundedInteger(value));
  return comparable ? { field, operator: "equals", expected: value } : { field, operator: "exists", expected: "" };
}

/** A name for the variable, from the field's own name and not used yet. */
export function variableName(path: FieldPath, taken: Iterable<string>): string {
  const key = [...path].reverse().find((k) => typeof k === "string") as string | undefined;
  const name = (key ?? "body").replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "value";
  const used = new Set(taken);
  let candidate = name;
  for (let n = 2; used.has(candidate); n++) candidate = `${name}_${n}`;
  return candidate;
}
