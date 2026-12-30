import assert from "node:assert/strict";
import { test } from "node:test";
import { loadJq } from "jq-wasm/inline";
import { evaluateFilter, MAX_FIELDS } from "../src/lib/jq/evaluate";
import { assertionField, assertionFor, captureExpression, variableName } from "../src/lib/jq/fields";

const jq = await loadJq();
const run = (body: unknown, filter: string) => evaluateFilter(jq, typeof body === "string" ? body : JSON.stringify(body), filter);
const BODY = {
  items: [{ id: 1, name: "Ann", tags: ["a", "b"] }, { id: 2, name: "Bob", tags: [] }],
  total: 2,
  next: null,
  "a.b": { "c-d": true },
};
const paths = (filter: string, body: unknown = BODY) => run(body, filter).fields?.map((f) => f.path);

test("shows every result and where it came from", () => {
  const result = run(BODY, ".items[].id");
  assert.equal(result.output, "1\n2");
  assert.deepEqual(result.fields, [
    { path: ["items", 0, "id"], type: "number", value: "1" },
    { path: ["items", 1, "id"], type: "number", value: "2" },
  ]);
});

test("select, pipes, optional and negative indexes keep their field", () => {
  assert.deepEqual(paths('.items[] | select(.name == "Bob") | .id'), [["items", 1, "id"]]);
  assert.deepEqual(paths(".items[-1].id"), [["items", 1, "id"]]);
  assert.deepEqual(paths(".total?"), [["total"]]);
  assert.deepEqual(paths("."), [[]]);
  assert.deepEqual(paths(".items[0].id # first"), [["items", 0, "id"]]);
  assert.deepEqual(paths(".total, .next"), [["total"], ["next"]]);
});

test("a computed value has no field", () => {
  for (const filter of [".items | length", ".items | map(.id)", "{a: .total}", ".total + 1", ".items[0:1]"]) {
    const result = run(BODY, filter);
    assert.equal(result.error, undefined, filter);
    assert.equal(result.fields, undefined, filter);
  }
});

test("objects and arrays report only their type", () => {
  assert.deepEqual(run(BODY, ".items").fields, [{ path: ["items"], type: "array", value: null }]);
});

test("stops collecting fields after the maximum", () => {
  const many = { items: Array.from({ length: MAX_FIELDS + 10 }, (_, id) => ({ id })) };
  assert.equal(run(many, ".items[].id").fields?.length, MAX_FIELDS + 1);
  assert.equal(run(many, ".items[].id").output?.split("\n").length, MAX_FIELDS + 10);
});

test("keeps numbers exactly as they were sent", () => {
  const body = '{"id":12345678901234567890,"price":1.10}';
  assert.equal(run(body, ".id").output, "12345678901234567890");
  assert.equal(run(body, ".price").output, "1.10");
  // The assertion engine rounds the id, so only its presence can be checked.
  assert.equal(assertionFor(run(body, ".id").fields![0])?.operator, "exists");
  // The assertion engine reads 1.10 as the number 1.1.
  assert.equal(assertionFor(run(body, ".price").fields![0])?.expected, "1.1");
});

test("several JSON documents in one body are filtered, without fields", () => {
  const result = run('{"id":1}\n{"id":2}', ".id");
  assert.equal(result.output, "1\n2");
  assert.equal(result.fields, undefined);
});

test("errors are short and readable", () => {
  assert.equal(run(BODY, ".items[").error, "Syntax error: unexpected end of file (column 7)");
  assert.equal(run(BODY, ".items.x").error, 'Cannot index array with string ("x")');
  assert.equal(run(BODY, "foo(1)").error, "foo/1 is not defined (column 1)");
  assert.equal(run("<html>", ".a").error, "The response is not valid JSON");
  assert.equal(run(BODY, '.items[].id, error("bad")').error, "bad");
  assert.ok(run(BODY, "halt_error").error);
  assert.equal(run(BODY, ".items[").output, undefined);
});

test("JSONPath gets a jq suggestion", () => {
  assert.match(run(BODY, "$.items[*].id").error!, /jq.*\.items\[\]\.id/);
  assert.match(run(BODY, "$['a.b']").error!, /\.\["a\.b"\]/);
  assert.match(run(BODY, "$..id").error!, /jq/);
});

test("a filter that starts with a dash is not read as an option", () => {
  assert.equal(run(BODY, "-.total").output, "-2");
  assert.ok(run(BODY, "-h").error);
});

test("a filter can't break out of the field lookup", () => {
  assert.ok(run(BODY, ".total) , (.next").error);
});

test("no result", () => {
  assert.deepEqual(run(BODY, "empty"), { output: "", fields: [] });
});

test("assertion fields", () => {
  assert.equal(assertionField(["items", 0, "id"]), "body.items[0].id");
  assert.equal(assertionField([0, "id"]), "body[0].id");
  assert.equal(assertionField([]), "body");
  assert.equal(assertionField(["a", "c-d"]), 'body.a["c-d"]');
  // The engine splits on dots and brackets even inside quotes, so these can't be written.
  for (const key of ["a.b", "a[0", 'a"b', "", "007", "{{x}}"]) assert.equal(assertionField([key]), null, key);
});

test("capture expressions", () => {
  const capture = (path: (string | number)[], type = "number") => captureExpression({ path, type, value: null });
  assert.equal(capture(["items", 0, "id"]), "{{$res.body.items[0].id}}");
  assert.equal(capture([0, "id"]), "{{$res.body[0].id}}");
  assert.equal(capture([], "object"), "{{$res.body}}");
  assert.equal(capture([], "string"), null);
  assert.equal(capture(["c-d"]), "{{$res.body.c-d}}");
  for (const path of [["a.b"], ["m", 0, 1], ["x}"], ["x[0]"], [""], [" x"]]) assert.equal(capture(path), null, String(path));
});

test("assertion rows", () => {
  const row = (value: string | null, type: string) => {
    const a = assertionFor({ path: ["x"], type, value })!;
    return [a.operator, a.expected];
  };
  assert.deepEqual(row("Ann", "string"), ["equals", "Ann"]);
  assert.deepEqual(row("false", "boolean"), ["equals", "false"]);
  assert.deepEqual(row(null, "null"), ["is-null", ""]);
  assert.deepEqual(row("", "string"), ["is-empty", ""]);
  assert.deepEqual(row(null, "array"), ["exists", ""]);
  // A table cell can't hold these exactly.
  for (const text of [" padded", "two\nlines", "{{env}}"]) assert.deepEqual(row(text, "string"), ["exists", ""], text);
});

test("variable names", () => {
  assert.equal(variableName(["items", 0, "id"], []), "id");
  assert.equal(variableName(["items", 0, "id"], ["id", "id_2"]), "id_3");
  assert.equal(variableName(["access-token"], []), "access_token");
  assert.equal(variableName([0], []), "body");
  assert.equal(variableName(["日本"], []), "value");
});
