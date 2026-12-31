import assert from "node:assert/strict";
import { test } from "node:test";
import { Schema } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import * as rows from "../src/lib/jq/insertRows";

const block = { group: "block", content: "table", attrs: { importedFrom: { default: null } } };
const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    text: {},
    request: { group: "block" },
    "request-separator": { group: "block", attrs: { uid: { default: null } } },
    linkedFile: { group: "block", attrs: { originalFile: {}, sectionUid: { default: null } } },
    table: { content: "tableRow+" },
    tableRow: { content: "tableCell+" },
    tableCell: { content: "paragraph+" },
    "assertions-table": block,
    "runtime-variables": block,
  },
});
const request = { type: "request" };
const line = { type: "paragraph" };
const separator = (uid: string | null) => ({ type: "request-separator", attrs: { uid } });
const table = (type: string, rows: string[][], importedFrom: string | null = null) => ({
  type,
  attrs: { importedFrom },
  content: [{ type: "table", content: rows.map((cells) => ({
    type: "tableRow",
    content: cells.map((text) => ({ type: "tableCell", content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }] })),
  })) }],
});

function editorWith(...content: any[]) {
  const editor: any = { state: EditorState.create({ schema, doc: schema.nodeFromJSON({ type: "doc", content }) }) };
  editor.view = { dispatch: (tr: any) => { editor.state = editor.state.apply(tr); } };
  return editor;
}
/** Block names, with a table's rows as "cell|cell". */
function shape(editor: any) {
  editor.state.doc.check();
  const out: any[] = [];
  editor.state.doc.forEach((node: any) => {
    const rows: string[] = [];
    node.firstChild?.type.name === "table" && node.firstChild.forEach((row: any) => {
      const cells: string[] = [];
      row.forEach((cell: any) => cells.push(cell.textContent));
      rows.push(cells.join("|"));
    });
    out.push(rows.length ? rows : node.type.name);
  });
  return out;
}
const id = { path: ["id"], type: "number", value: "7" };
const name = { path: ["name"], type: "string", value: "Ann" };
const link = (originalFile: string, sectionUid: string | null = null) => ({ type: "linkedFile", attrs: { originalFile, sectionUid } });
/** What the app has loaded for each linked file. */
const files: Record<string, any[]> = {
  "one.void": [request, line],
  "one-named.void": [separator("n"), request],
  "two.void": [request, separator("second"), request],
  "nested.void": [request, link("two.void")],
};
const linkedBlocks = ({ originalFile, sectionUid }: any) => (sectionUid ? [request] : files[originalFile]);
const addAssertions = (editor: any, source: rows.ResponseSource, fields: any[]) => rows.addAssertions(editor, source, fields, linkedBlocks);
const addVariable = (editor: any, source: rows.ResponseSource, field: any) => rows.addVariable(editor, source, field, linkedBlocks);
const from = (sectionId: string) => ({ tabId: "t", sectionId });

test("a new table goes to the end of its request, before the empty last line", () => {
  const editor = editorWith(request, separator("b"), request, line);
  assert.equal(addAssertions(editor, from("default"), [id]), "Added 1 assertion");
  assert.equal(addAssertions(editor, from("b"), [id, name]), "Added 2 assertions");
  assert.deepEqual(shape(editor), [
    "request", ["Assert body.id|body.id|equals|7"],
    "request-separator", "request", ["Assert body.id|body.id|equals|7", "Assert body.name|body.name|equals|Ann"], "paragraph",
  ]);
});

test("rows join the request's own table, replacing its empty rows", () => {
  const editor = editorWith(request, table("assertions-table", [["ok", "status", "equals", "200"], ["", "", "", ""]]));
  addAssertions(editor, from("default"), [id]);
  assert.deepEqual(shape(editor), ["request", ["ok|status|equals|200", "Assert body.id|body.id|equals|7"]]);
});

test("a field that is already asserted is skipped", () => {
  const editor = editorWith(request, table("assertions-table", [["", "body.id", "exists", ""]]));
  assert.equal(addAssertions(editor, from("default"), [id]), "Already asserted");
  assert.equal(addAssertions(editor, from("default"), [id, name, name]), "Added 1 assertion");
});

test("a table linked from another file is left alone", () => {
  const editor = editorWith(request, table("assertions-table", [["", "status", "equals", "200"]], "other.void"));
  addAssertions(editor, from("default"), [id]);
  assert.equal(shape(editor).length, 3);
});

test("variables: unique names, no duplicates, and the table's own column count", () => {
  const editor = editorWith(request, table("runtime-variables", [["id", "{{$res.body.other}}"]]), separator(null), request);
  assert.equal(addVariable(editor, from("#1"), id), "Next run saves {{process.id_2}}");
  assert.equal(addVariable(editor, from("#1"), id), "Already saved as {{process.id_2}}");
  addVariable(editor, from("default"), name);
  assert.deepEqual(shape(editor), [
    "request", ["id|{{$res.body.other}}", "name|{{$res.body.name}}"],
    "request-separator", "request", ["id_2|{{$res.body.id}}|"],
  ]);
});

test("a deleted request changes nothing", () => {
  const editor = editorWith(request);
  assert.equal(addAssertions(editor, from("gone"), [id]), "This request isn't in the open file");
  assert.equal(addVariable(editor, from("gone"), id), "This request isn't in the open file");
  assert.deepEqual(shape(editor), ["request"]);
});

const GONE = "This request isn't in the open file";

test("a request from a linked file with several requests changes nothing", () => {
  for (const file of ["two.void", "nested.void", "not-loaded.void"]) {
    const editor = editorWith(link(file), separator("b"), link(file), separator("own"), request);
    for (const section of ["default", "b", "second"]) {
      assert.equal(addAssertions(editor, from(section), [id]), GONE, `${file} ${section}`);
      assert.equal(addVariable(editor, from(section), id), GONE, `${file} ${section}`);
    }
    assert.deepEqual(shape(editor), ["linkedFile", "request-separator", "linkedFile", "request-separator", "request"]);
    assert.equal(addAssertions(editor, from("own"), [id]), "Added 1 assertion");
    assert.equal(shape(editor).length, 6);
  }
});

test("a linked file with one request, or one linked request, still gets the table after it", () => {
  for (const linked of [link("one.void"), link("one-named.void"), link("two.void", "second")]) {
    const editor = editorWith(linked, separator("own"), request);
    assert.equal(addAssertions(editor, from("default"), [id]), "Added 1 assertion");
    assert.deepEqual(shape(editor), ["linkedFile", ["Assert body.id|body.id|equals|7"], "request-separator", "request"]);
  }
});

test("a request known by its position is counted after the linked file's requests", () => {
  const editor = editorWith(link("two.void"), separator(null), request, separator(null), request);
  assert.equal(addAssertions(editor, from("#1"), [id]), GONE);
  assert.equal(addAssertions(editor, from("#2"), [id]), "Added 1 assertion");
  assert.deepEqual(shape(editor), [
    "linkedFile", "request-separator", "request", ["Assert body.id|body.id|equals|7"], "request-separator", "request",
  ]);
});
