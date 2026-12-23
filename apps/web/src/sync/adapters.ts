import type { AccountKind } from "@taskies/wasm";
import { CaldavAdapter } from "@web/sync/caldav";
import { EtesyncAdapter } from "@web/sync/etesync";
import { TaskiesAdapter } from "@web/sync/taskies";
import type { Adapter } from "@web/sync/types";
import { WebdavAdapter } from "@web/sync/webdav";

/** The adapters that work everywhere; DAVx⁵ comes with the Android app's own page. */
export function syncAdapters(): Partial<Record<AccountKind, Adapter>> {
  return {
    taskies: new TaskiesAdapter(),
    caldav: new CaldavAdapter(),
    etesync: new EtesyncAdapter(),
    webdav: new WebdavAdapter(),
  };
}
