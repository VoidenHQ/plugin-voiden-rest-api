import workerSource from "virtual:jq-worker";
import type { FilterResult } from "./evaluate";

const TIMEOUT_MS = 10_000;

/** One response body's jq worker. It starts with the first filter and only runs the latest one. */
export class JqClient {
  private worker: Worker | null = null;
  private sentBody: string | null = null;
  private cancelRun: (() => void) | null = null;

  /** Resolves to null when a newer filter replaced this one. */
  run(body: string, filter: string): Promise<FilterResult | null> {
    this.cancelRun?.();
    return new Promise((resolve) => {
      const worker = (this.worker ??= startWorker());
      const finish = (result: FilterResult | null, stop: boolean) => {
        clearTimeout(timer);
        this.cancelRun = null;
        // jq can't be interrupted, so a run that has to end early takes its worker with it.
        if (stop) this.stop();
        resolve(result);
      };
      const timer = setTimeout(() => finish({ error: "The filter took too long and was stopped" }, true), TIMEOUT_MS);
      this.cancelRun = () => finish(null, true);
      worker.onmessage = ({ data }) => finish(data, false);
      worker.onerror = () => finish({ error: "The filter could not be run" }, true);
      worker.postMessage(body === this.sentBody ? { filter } : { body, filter });
      this.sentBody = body;
    });
  }

  dispose() {
    this.cancelRun?.();
    this.stop();
  }

  private stop() {
    this.worker?.terminate();
    this.worker = null;
    this.sentBody = null;
  }
}

function startWorker(): Worker {
  const url = URL.createObjectURL(new Blob([workerSource], { type: "application/javascript" }));
  const worker = new Worker(url);
  URL.revokeObjectURL(url);
  return worker;
}
