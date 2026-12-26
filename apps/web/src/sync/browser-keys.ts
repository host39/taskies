// RSAuth owns the browser key, sign-in identity and cross-tab notifications (ADR-030).
import { forgetKept, type KeptKeys, keepUnlocked } from "@rsauth/vault/kept";
import type { DataKey } from "@web/sync/types";

type Session = { keys: KeptKeys; url: string; subject: string };

export class BrowserKeys {
  private readonly sessions = new Map<string, Session>();

  close() {
    for (const session of this.sessions.values()) session.keys.close();
    this.sessions.clear();
  }

  async open(
    id: string,
    url: string,
    subject: string,
    ended: () => void
  ): Promise<DataKey | undefined> {
    if (typeof indexedDB === "undefined") return;
    this.sessions.get(id)?.keys.close();
    const keys = await keepUnlocked(url, subject, () => {
      if (this.sessions.get(id)?.keys !== keys) return;
      this.sessions.delete(id);
      ended();
    });
    this.sessions.set(id, { keys, url, subject });
    const stored = await keys.load();
    if (!stored || this.sessions.get(id)?.keys !== keys) return;
    const [kid, key, extra] = stored.split(".");
    if (kid && key && extra === undefined) return { kid, key };
  }

  async save(id: string, key: DataKey) {
    // The pinned client accepts the two base64url strings in its Keys format.
    await this.sessions.get(id)?.keys.save(`${key.kid}.${key.key}`);
  }

  async drop(id: string) {
    await this.sessions.get(id)?.keys.drop();
  }

  async end(id: string) {
    const session = this.sessions.get(id);
    // A tab whose session already ended must not clear a newer sign-in.
    if (!session) return;
    this.sessions.delete(id);
    session.keys.close();

    await forgetKept(session.url, session.subject);
  }
}
