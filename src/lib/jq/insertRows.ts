/**
 * Adds rows made from a filtered response to the request it belongs to: to the first
 * assertions table or runtime-variables block of its section, or to a new one at the end.
 */
import { assertionFor, captureExpression, variableName } from "./fields";
import type { ResultField } from "./evaluate";

/** Set by the app on the response panel's editor (ResponseViewer). */
export interface ResponseSource {
  tabId: string;
  /** "default" for the first request, else its separator's uid, or "#N" when it has none. */
  sectionId: string;
}

/** The top-level blocks the app loaded for a linked file, or undefined when it has none. */
export type LinkedBlocks = (link: { originalFile: string; sectionUid: string | null }) => any[] | undefined;

/** How many requests a linked file adds after its first one. Infinity when that isn't known. */
function extraRequests(link: any, linkedBlocks: LinkedBlocks, depth = 0): number {
  if (depth > 10) return 0; // Where the app stops too, e.g. for files that link each other.
  const blocks = linkedBlocks(link);
  if (!blocks) return Infinity;
  let extra = 0;
  blocks.forEach((block, i) => {
    // A separator at the top doesn't count: the open file has its own.
    if (block.type === "request-separator" && i > 0) extra++;
    else if (block.type === "linkedFile") extra += extraRequests(block.attrs, linkedBlocks, depth + 1);
  });
  return extra;
}

/**
 * `null` when the request was deleted, or comes from a linked file with several requests:
 * a table can only go after the whole link, where it would belong to the last of them.
 */
type Section = { from: number; to: number } | null;

function findSection(doc: any, sectionId: string, linkedBlocks: LinkedBlocks): Section {
  let from = sectionId === "default" ? 0 : -1;
  let to = doc.content.size;
  let index = 0;
  let closed = false;
  let severalLinked = false;
  doc.forEach((child: any, offset: number) => {
    if (closed) return;
    if (child.type.name === "linkedFile") {
      const extra = extraRequests(child.attrs, linkedBlocks);
      index += extra;
      if (from >= 0 && extra > 0) severalLinked = true;
    }
    if (child.type.name !== "request-separator") return;
    index++;
    if (from >= 0) {
      to = offset;
      closed = true;
    } else if (child.attrs.uid === sectionId || sectionId === `#${index}`) {
      from = offset + child.nodeSize;
    }
  });
  return from < 0 || severalLinked ? null : { from, to };
}

/** The section's own block of this type. Blocks linked from another file are not in the document. */
function findBlock(doc: any, section: { from: number; to: number }, type: string): { node: any; pos: number } | null {
  let found: { node: any; pos: number } | null = null;
  doc.forEach((node: any, pos: number) => {
    if (!found && node.type.name === type && !node.attrs.importedFrom && pos >= section.from && pos < section.to) found = { node, pos };
  });
  return found;
}

const rowsOf = (block: any): any[] => {
  const rows: any[] = [];
  block?.firstChild?.forEach((row: any) => rows.push(row));
  return rows;
};
const cellText = (row: any, column: number): string => (column < row.childCount ? row.child(column).textContent.trim() : "");

function addRows(editor: any, section: { from: number; to: number }, type: string, rows: string[][]) {
  const { doc, schema, tr } = editor.state;
  const block = findBlock(doc, section, type);
  const kept = rowsOf(block?.node).filter((row) => row.textContent.trim() !== "");
  const columns = kept[0]?.childCount ?? rows[0].length;
  const added = rows.map((cells) =>
    schema.nodeFromJSON({
      type: "tableRow",
      content: Array.from({ length: columns }, (_, i) => ({
        type: "tableCell",
        content: [cells[i] ? { type: "paragraph", content: [{ type: "text", text: cells[i] }] } : { type: "paragraph" }],
      })),
    }),
  );
  if (block) {
    // Replaced in one step, because a table can't be without rows in between.
    const start = block.pos + 2;
    tr.replaceWith(start, start + block.node.firstChild.content.size, [...kept, ...added]);
  } else {
    const table = schema.nodes.table.create(null, added);
    tr.insert(endOfSection(doc, section), schema.nodes[type].create(null, table));
  }
  editor.view.dispatch(tr);
}

/** Before the empty line that usually ends a section. */
function endOfSection(doc: any, { from, to }: { from: number; to: number }): number {
  const last = doc.resolve(to).nodeBefore;
  const isEmptyLine = last?.type.name === "paragraph" && last.content.size === 0;
  return isEmptyLine && to - last.nodeSize >= from ? to - last.nodeSize : to;
}

const GONE = "This request isn't in the open file";
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Both return the message to show. */
export function addAssertions(editor: any, source: ResponseSource, fields: ResultField[], linkedBlocks: LinkedBlocks): string {
  const { doc } = editor.state;
  const section = findSection(doc, source.sectionId, linkedBlocks);
  if (!section) return GONE;
  const existing = new Set(rowsOf(findBlock(doc, section, "assertions-table")?.node).map((row) => cellText(row, 1)));
  const rows: string[][] = [];
  for (const { field, operator, expected } of fields.flatMap((f) => assertionFor(f) ?? [])) {
    if (existing.has(field)) continue;
    existing.add(field);
    rows.push([`Assert ${field}`, field, operator, expected]);
  }
  if (rows.length === 0) return "Already asserted";
  addRows(editor, section, "assertions-table", rows);
  return `Added ${count(rows.length, "assertion")}`;
}

export function addVariable(editor: any, source: ResponseSource, field: ResultField, linkedBlocks: LinkedBlocks): string {
  const { doc } = editor.state;
  const section = findSection(doc, source.sectionId, linkedBlocks);
  if (!section) return GONE;
  const expression = captureExpression(field)!;
  const inSection = rowsOf(findBlock(doc, section, "runtime-variables")?.node);
  const same = inSection.find((row) => cellText(row, 1) === expression);
  if (same) return `Already saved as {{process.${cellText(same, 0)}}}`;

  // Variables are shared by the whole project, so a name used by another request here is taken too.
  const taken: string[] = [];
  doc.forEach((node: any) => {
    if (node.type.name === "runtime-variables") taken.push(...rowsOf(node).map((row) => cellText(row, 0)));
  });
  const name = variableName(field.path, taken);
  addRows(editor, section, "runtime-variables", [[name, expression, ""]]);
  return `Next run saves {{process.${name}}}`;
}
