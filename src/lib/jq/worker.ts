/** Runs jq off the main thread, so a slow filter never freezes the app. Bundled to text by build.mjs. */
import { loadJq } from "jq-wasm/inline";
import { evaluateFilter } from "./evaluate";

let body = "";
let jq: ReturnType<typeof loadJq> | undefined;

self.onmessage = async ({ data }: MessageEvent<{ body?: string; filter: string }>) => {
  // The body is only sent when it changed.
  if (data.body !== undefined) body = data.body;
  try {
    jq ??= loadJq();
    self.postMessage(evaluateFilter(await jq, body, data.filter));
  } catch {
    // jq aborts when it runs out of memory, and can't be used again after that.
    jq = undefined;
    self.postMessage({ error: "The response or the result is too large to filter" });
  }
};
