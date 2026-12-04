// Asks the browser to keep IndexedDB data under storage pressure (#10). Without it, a browser
// may clear the site's data, and with it every task.

export type Persistence = "persisted" | "best-effort" | "unsupported";

export async function requestPersistence(): Promise<Persistence> {
  const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
  if (!storage?.persist) {
    return "unsupported";
  }
  if (await storage.persisted()) {
    return "persisted";
  }
  return (await storage.persist()) ? "persisted" : "best-effort";
}
