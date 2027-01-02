import { loadDomain } from "@taskies/wasm";
import { AssistantContext, type AssistantValue } from "@web/assistant/hooks";
import { Providers } from "@web/assistant/providers";
import { hostPort } from "@web/background/host";
import { answerWorker, backgroundSync, startBackgroundPage } from "@web/background/sync";
import { AppBackups } from "@web/backups/app";
import { BrowserShelf, canPickFolder } from "@web/backups/browser";
import { AppBackupsContext } from "@web/backups/hooks";
import { deviceShelf } from "@web/backups/shelf";
import { CAPTURE_WINDOW, listenCaptures } from "@web/capture/desktop";
import { ErrorBoundary } from "@web/components/Error/ErrorBoundary";
import { CenteredPage } from "@web/components/Layout/CenteredPage";
import type { Notices } from "@web/components/Shell/Shell";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { DefaultLoading } from "@web/components/Suspense/DefaultLoading";
import { UpdateNotice } from "@web/components/UpdateNotice/UpdateNotice";
import { log } from "@web/logging";
import { isAndroid, isNative, startNative } from "@web/native";
import { startPwa } from "@web/pwa/release";
import { BrowserNotifier } from "@web/reminders/browser";
import { DailySummaries } from "@web/reminders/daily";
import { DesktopSnoozes } from "@web/reminders/desktop";
import { type Platform, RemindersContext, type RemindersValue } from "@web/reminders/hooks";
import { MobileNotifier, MobileSchedule } from "@web/reminders/mobile";
import { NativeNotifier } from "@web/reminders/native";
import { Reminders } from "@web/reminders/reminders";
import { Siren } from "@web/reminders/siren";
import { startTray } from "@web/reminders/tray";
import { AppRouter } from "@web/routes";
import { AppReturn } from "@web/routes/auth/return";
import { IndexedDbStore, UnsupportedStoreVersion } from "@web/store/indexeddb";
import { MemoryStore } from "@web/store/memory";
import { type Persistence, requestPersistence } from "@web/store/persist";
import type { Store } from "@web/store/types";
import { syncAdapters } from "@web/sync/adapters";
import { DavxAdapter, hasDavx } from "@web/sync/davx";
import { Sync } from "@web/sync/engine";
import { SyncContext } from "@web/sync/hooks";
import { NativeKeys } from "@web/sync/keys";
import { applyTheme, readTheme } from "@web/theme";
import { AndroidWidgets } from "@web/widgets/android";
import { WorkspaceContext } from "@web/workspace/hooks";
import { Workspace } from "@web/workspace/workspace";
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

applyTheme(readTheme());

/**
 * SQLite in the Tauri apps; IndexedDB in a browser, or memory when the browser refuses it (some
 * private windows).
 */
async function openStore(): Promise<{ store: Store; memory: boolean }> {
  if (isNative()) return { store: await startNative(), memory: false };
  try {
    return { store: await IndexedDbStore.open(), memory: false };
  } catch (error) {
    if (error instanceof UnsupportedStoreVersion) throw error;
    log("warn", "web.store.open.failed", { error: String(error) });
    return { store: new MemoryStore(), memory: true };
  }
}

async function persistence(memory: boolean): Promise<Persistence> {
  if (memory) return "unsupported";
  // The apps keep their data in a file that the system never clears.
  if (isNative()) return "persisted";
  try {
    return await requestPersistence();
  } catch (error) {
    log("warn", "web.store.persist.failed", { error: String(error) });
    return "unsupported";
  }
}

async function start(element: HTMLElement): Promise<void> {
  const root = ReactDOM.createRoot(element);
  root.render(<DefaultLoading />);
  try {
    await openApp(root);
  } catch (error) {
    log("error", "web.start.failed", { error: String(error) });
    root.render(
      <CenteredPage innerClassName="space-y-4">
        <StatusNotice tone="error" title="Taskies couldn’t start" className="text-left">
          {error instanceof UnsupportedStoreVersion
            ? error.message
            : "Reload the app to try again."}
        </StatusNotice>
        <button type="button" className="primary-button" onClick={() => location.reload()}>
          Reload
        </button>
      </CenteredPage>
    );
  }
}

async function startReminders(workspace: Workspace, store: Store, sync: Sync) {
  // Reminders (#7): the desktop app notifies from the app, phones get the coming week scheduled
  // with the system, and the browser notifies while a tab is open.
  const platform: Platform = !isNative() ? "browser" : isAndroid() ? "mobile" : "desktop";
  const notifier =
    platform === "desktop"
      ? new NativeNotifier()
      : platform === "mobile"
        ? new MobileNotifier()
        : new BrowserNotifier();
  // Desktop and browser beep while a repeating reminder is unhandled; phones ring natively.
  const foreground = platform === "mobile" ? {} : { sound: new Siren(), sync };
  const reminders: RemindersValue = {
    reminders: new Reminders(
      workspace,
      notifier,
      undefined,
      undefined,
      foreground.sound,
      foreground.sync,
      platform === "desktop" ? await DesktopSnoozes.open(store) : undefined
    ),
    notifier,
    platform,
  };
  const schedule = new MobileSchedule(workspace, reminders.reminders, notifier);
  if (platform === "mobile") {
    schedule
      .start()
      .catch((error: unknown) =>
        log("warn", "web.reminders.start.failed", { error: String(error) })
      );
  } else {
    reminders.reminders.start();
  }
  if (notifier instanceof NativeNotifier || notifier instanceof BrowserNotifier) {
    new DailySummaries(workspace, store, (body) => notifier.showSummary(body)).start();
  }
  return { reminders, schedule };
}

async function startAppBackups(
  workspace: Workspace,
  store: Store,
  memory: boolean,
  platform: Platform
): Promise<AppBackups> {
  const native = isNative() ? await import("@web/backups/native") : undefined;
  const invoke = native && (await native.NativeShelf.invoker());
  const shelf =
    native && invoke
      ? platform === "desktop"
        ? new native.DesktopShelf(invoke)
        : new native.NativeShelf(invoke)
      : canPickFolder()
        ? new BrowserShelf()
        : deviceShelf();
  const backups = new AppBackups(workspace, store, shelf);
  // Android runs due backups while the app is closed (`BackupWorker.kt`).
  if (native && invoke && isAndroid()) await backups.connect(native.scheduleLink(invoke));
  if (!memory) backups.start();

  return backups;
}

async function openApp(root: ReactDOM.Root): Promise<void> {
  // The task rules run in WebAssembly; load them once before the first render.
  await loadDomain();
  const { store, memory } = await openStore();
  const workspace = await Workspace.open(store);
  // Sync accounts (`docs/sync.md`): every local write goes to the outbox of its account.
  const sync = await Sync.open(
    workspace,
    store,
    { ...syncAdapters(), ...(hasDavx() ? { davx: new DavxAdapter() } : {}) },
    { schedule: true, keys: isNative() ? await NativeKeys.open() : undefined }
  );
  const notices: Notices = { memory, persistence: await persistence(memory) };
  const { reminders, schedule } = await startReminders(workspace, store, sync);
  const { platform } = reminders;
  if (platform === "desktop") {
    startTray(workspace).catch((error: unknown) =>
      log("warn", "web.tray.start.failed", { error: String(error) })
    );
    // Quick capture (`docs/capture.md`): the capture window sends its text here.
    listenCaptures(workspace).catch((error: unknown) =>
      log("warn", "web.capture.start.failed", { error: String(error) })
    );
  }

  // Home screen widgets (`docs/widgets.md`): a widget may have opened the app at a list or task.
  if (platform === "mobile" && isAndroid()) {
    const widgets = new AndroidWidgets(workspace);
    const route = await widgets.launch();
    if (route) globalThis.history.replaceState(null, "", route);
    widgets
      .start()
      .catch((error: unknown) => log("warn", "web.widgets.start.failed", { error: String(error) }));
    answerWorker((remindersOnly) =>
      remindersOnly ? schedule.schedule() : backgroundSync({ sync, widgets, schedule })
    );
  }

  // Signed-in Taskies servers can offer their administrator-configured assistant.
  const providers = new Providers();
  providers.watch(sync);
  const assistant: AssistantValue = { providers };

  const backups = await startAppBackups(workspace, store, memory, platform);

  root.render(
    <React.StrictMode>
      <BrowserRouter>
        <ErrorBoundary>
          <WorkspaceContext.Provider value={workspace}>
            <SyncContext.Provider value={sync}>
              <RemindersContext.Provider value={reminders}>
                <AssistantContext.Provider value={assistant}>
                  {isNative() && <AppReturn />}
                  <AppBackupsContext.Provider value={backups}>
                    <AppRouter notices={notices} />
                  </AppBackupsContext.Provider>
                </AssistantContext.Provider>
              </RemindersContext.Provider>
            </SyncContext.Provider>
          </WorkspaceContext.Provider>
        </ErrorBoundary>
        <UpdateNotice />
      </BrowserRouter>
    </React.StrictMode>
  );
}

/**
 * The desktop capture window (`docs/capture.md`) shows only its field, Android's background page
 * (`docs/sync.md`) shows nothing and syncs; every other window is the app.
 */
async function boot(root: HTMLElement): Promise<void> {
  const port = hostPort();
  if (port) {
    startBackgroundPage(port);
    return;
  }
  if (isNative() && !isAndroid()) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    if (getCurrentWindow().label === CAPTURE_WINDOW) {
      const { startCapture } = await import("@web/capture/window");
      startCapture(root);
      return;
    }
  }
  await start(root);
}

const root = document.getElementById("root");
if (root) {
  boot(root).catch((error: unknown) => {
    log("error", "web.start.failed", { error: String(error) });
  });
}

startPwa();
