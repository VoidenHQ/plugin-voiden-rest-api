import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Filter, ListChecks, Variable, X } from "lucide-react";
import { useVoidenEditorStore } from "@/core/editors/voiden/VoidenEditor";
import { JqClient } from "../lib/jq/client";
import { MAX_FIELDS, type FilterResult } from "../lib/jq/evaluate";
import { assertionField, captureExpression } from "../lib/jq/fields";
import { addAssertions, addVariable, type LinkedBlocks, type ResponseSource } from "../lib/jq/insertRows";

const TYPING_PAUSE_MS = 250;
/** Where the app keeps the content of linked files (LinkedFile.tsx). */
const LINKED_FILES = "voiden-wrapper:linkedFileContent";

/** The filter of each request, so it is still there after the next run or a tab switch. */
const savedFilters = new Map<string, string>();

export interface ResponseFilterState {
  filter: string;
  setFilter: (filter: string) => void;
  /** Null without a filter. While a new one runs, this is still the previous result. */
  result: FilterResult | null;
  running: boolean;
}

/** `body` is null when the response isn't shown as JSON, so there is nothing to filter. */
export function useResponseFilter(body: string | null, source: ResponseSource | undefined): ResponseFilterState {
  const key = source ? `${source.tabId}:${source.sectionId}` : null;
  const [filter, setFilterState] = React.useState(() => (key && savedFilters.get(key)) || "");
  const [result, setResult] = React.useState<FilterResult | null>(null);
  const [running, setRunning] = React.useState(false);
  const client = React.useRef<JqClient | null>(null);

  React.useEffect(
    () => () => {
      client.current?.dispose();
      client.current = null;
    },
    [],
  );

  const query = filter.trim();
  React.useEffect(() => {
    if (body === null || !query) {
      setResult(null);
      setRunning(false);
      return;
    }
    let outdated = false;
    setRunning(true);
    const timer = setTimeout(async () => {
      client.current ??= new JqClient();
      const next = await client.current.run(body, query);
      if (outdated || !next) return;
      setResult(next);
      setRunning(false);
    }, TYPING_PAUSE_MS);
    return () => {
      outdated = true;
      clearTimeout(timer);
    };
  }, [body, query]);

  const setFilter = (next: string) => {
    if (key) savedFilters.set(key, next);
    setFilterState(next);
  };
  return { filter, setFilter, result, running };
}

/** Why the results can't become an assertion or a variable, or null when they can. */
function whyNot(result: FilterResult, purpose: "assertion" | "variable"): string | null {
  const { fields } = result;
  if (!fields) return "This filter makes new values. Pick fields of the response instead, e.g. .items[0].id";
  if (purpose === "variable") {
    if (fields.length > 1) return "A variable holds one value. Narrow the filter to one result, e.g. .items[0].id";
    return captureExpression(fields[0]) ? null : "Runtime variables can't read this field";
  }
  if (fields.length > MAX_FIELDS) return `Narrow the filter to ${MAX_FIELDS} results or fewer`;
  return fields.some(({ path }) => assertionField(path)) ? null : "Assertions can't read this field";
}

export const ResponseFilterBar: React.FC<ResponseFilterState & { source: ResponseSource | undefined }> = ({
  filter,
  setFilter,
  result,
  running,
  source,
}) => {
  const editor: any = useVoidenEditorStore((s: any) => s.editor);
  const queryClient = useQueryClient();
  const [note, setNote] = React.useState("");
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => setNote(""), [filter]);
  React.useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), 4000);
    return () => clearTimeout(timer);
  }, [note]);

  const [slow, setSlow] = React.useState(false);
  React.useEffect(() => {
    setSlow(false);
    if (!running) return;
    const timer = setTimeout(() => setSlow(true), 500);
    return () => clearTimeout(timer);
  }, [running, filter]);

  const live = source && editor && !editor.isDestroyed && editor.isEditable && editor.storage?.tabId === source.tabId ? editor : null;
  const ready = result?.output !== undefined && !running ? result : null;

  const copy = async () => {
    await navigator.clipboard.writeText(ready!.output!);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const action = (label: string, icon: React.ReactNode, problem: string | null, onClick: () => void) => (
    // The title is on the wrapper, because a disabled button doesn't show one.
    <span title={problem ?? label}>
      <button
        type="button"
        aria-label={label}
        disabled={!!problem}
        onClick={onClick}
        className="px-2 py-1 text-xs rounded text-comment hover:bg-active disabled:opacity-40 disabled:hover:bg-transparent"
        style={{ cursor: problem ? "default" : "pointer" }}
      >
        {icon}
      </button>
    </span>
  );
  const createAction = (label: string, icon: React.ReactNode, purpose: "assertion" | "variable", create: (linkedBlocks: LinkedBlocks) => string) =>
    action(label, icon, live ? whyNot(ready!, purpose) : "Open this request's file to use this", async () => {
      // A linked file may have changed on disk since it was loaded.
      await queryClient.refetchQueries({ queryKey: [LINKED_FILES] });
      if (live.isDestroyed) return;
      setNote(create(({ originalFile, sectionUid }) => queryClient.getQueryData([LINKED_FILES, originalFile, sectionUid ?? null])));
    });

  return (
    <div className="border-b border-border" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-1 px-3 py-1.5">
        <Filter size={13} className="text-comment shrink-0" />
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || !filter) return;
            e.stopPropagation();
            setFilter("");
          }}
          placeholder="Filter with jq, e.g. .items[].id"
          aria-label="Filter the response with jq"
          aria-invalid={!!result?.error}
          spellCheck={false}
          autoComplete="off"
          className="flex-1 min-w-0 px-1 py-0.5 text-xs bg-transparent text-text placeholder:text-comment outline-none"
          style={{ fontFamily: "var(--font-family-mono)" }}
        />
        {ready?.output && (
          <>
            {action(
              copied ? "Copied!" : "Copy the filtered result",
              copied ? <Check size={13} className="text-status-success" /> : <Copy size={13} />,
              null,
              copy,
            )}
            {source && editor?.schema?.nodes["assertions-table"] &&
              createAction("Create assertions from the result", <ListChecks size={13} />, "assertion", (linked) => addAssertions(live, source, ready.fields!, linked))}
            {source &&
              createAction("Create a runtime variable from the result", <Variable size={13} />, "variable", (linked) => addVariable(live, source, ready.fields![0], linked))}
          </>
        )}
        {filter && action("Clear the filter", <X size={13} />, null, () => setFilter(""))}
      </div>
      {result?.error && !running && (
        <div role="alert" className="px-3 pb-2 text-xs text-status-error" style={{ fontFamily: "var(--font-family-mono)" }}>
          {result.error}
        </div>
      )}
      {(slow || note || ready?.output === "") && (
        <div role="status" className="px-3 pb-2 text-xs text-comment">
          {slow ? "Filtering…" : note || "No results"}
        </div>
      )}
    </div>
  );
};
