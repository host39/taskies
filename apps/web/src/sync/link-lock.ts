/** Coordinate the shared device store. Only account IDs travel between tabs. */
export class LinkLock {
  private readonly channel =
    typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
      ? new BroadcastChannel("taskies-link-control")
      : undefined;

  constructor(cancel: (id: string) => void) {
    this.channel?.addEventListener("message", (event) => {
      if (typeof event.data === "string") cancel(event.data);
    });
  }

  interrupt(id: string) {
    this.channel?.postMessage(id);
  }
  close() {
    this.channel?.close();
  }

  async run<T>(id: string, signal: AbortSignal, job: () => Promise<T>) {
    if (typeof navigator !== "undefined" && navigator.locks) {
      return navigator.locks.request(`taskies-links-${id}`, { signal }, job);
    }
    return job();
  }
}

/** Cancel just the waiter. The independent account sync can finish normally. */
export function waitForAccount(run: Promise<void>, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const stop = () => reject(new Error("Canceled."));
    signal.addEventListener("abort", stop, { once: true });
    run.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) stop();
  });
}
