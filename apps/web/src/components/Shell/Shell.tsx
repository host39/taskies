import type { Task } from "@taskies/wasm";
import { hiddenProjects } from "@web/assistant/assistant";
import { useHelperReady } from "@web/assistant/hooks";
import { assistantView, type ViewDetails } from "@web/assistant/view";
import { startBack } from "@web/back";
import type { ChatState } from "@web/components/Assistant/Chat";
import { Banner } from "@web/components/Banner/Banner";
import { useDeletion } from "@web/components/Dialog/DeleteRecords";
import { DragProvider } from "@web/components/Drag/DragProvider";
import { FilterEditor } from "@web/components/Filters/FilterEditor";
import { QuickAddDialog } from "@web/components/QuickAdd/QuickAddDialog";
import { SnoozeOptionsDialog } from "@web/components/Reminders/SnoozeOptionsDialog";
import { SearchDialog } from "@web/components/Search/SearchDialog";
import {
  type Defaults,
  type FilterDraft,
  message,
  type Notice,
  OpenTaskContext,
  type SearchStart,
  type Ui,
  UiContext,
} from "@web/components/Shell/ui";
import { usePhone } from "@web/components/Shell/usePhone";
import { useShortcuts } from "@web/components/Shell/useShortcuts";
import { useToday } from "@web/components/Shell/useToday";
import { switchView } from "@web/components/Shell/viewKeys";
import { ShortcutsDialog } from "@web/components/Shortcuts/ShortcutsDialog";
import { Sidebar } from "@web/components/Sidebar/Sidebar";
import { TaskDetail } from "@web/components/TaskDetail/TaskDetail";
import { TaskSheet } from "@web/components/TaskSheet/TaskSheet";
import { Toasts } from "@web/components/Toast/Toasts";
import { BottomBar } from "@web/components/TopBar/BottomBar";
import { PullToSync } from "@web/components/TopBar/PullToSync";
import { log } from "@web/logging";
import { useReminders } from "@web/reminders/hooks";
import type { SnoozeRequest } from "@web/reminders/reminders";
import path, { linkActions } from "@web/routes/path";
import { type Action, isMac, keyText, type ViewKey } from "@web/shortcuts";
import type { Persistence } from "@web/store/persist";
import { followTheme } from "@web/theme";
import { useWorkspace } from "@web/workspace/hooks";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LuPanelLeft } from "react-icons/lu";
import { Outlet, useLocation, useMatch, useNavigate } from "react-router-dom";

/** What the app learned while opening storage, shown as notices. */
export type Notices = {
  /** IndexedDB failed to open: tasks live in memory only. */
  memory: boolean;
  persistence: Persistence;
};

const NOTICE_KEY = "taskies.notice.best-effort";

function seen(): boolean {
  try {
    return globalThis.localStorage?.getItem(NOTICE_KEY) === "seen";
  } catch {
    return false;
  }
}

/** Moves the focus to the next (`1`) or previous task row of the page. */
function stepTask(direction: 1 | -1): void {
  const rows = [...document.querySelectorAll<HTMLElement>("#main [data-open-task]")];
  const at = rows.findIndex((row) => row.parentElement?.contains(document.activeElement));
  const next = at < 0 ? (direction > 0 ? 0 : rows.length - 1) : at + direction;
  rows[next]?.focus();
}

function useSidebarVisibility(phone: boolean, pathname: string) {
  const [sidebar, setSidebar] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const closeDrawer = useCallback(() => setDrawer(false), []);

  // Navigation and resizing close the phone drawer without resetting the desktop sidebar.
  // biome-ignore lint/correctness/useExhaustiveDependencies: run on page and breakpoint changes
  useEffect(closeDrawer, [closeDrawer, pathname, phone]);

  return {
    sidebar: phone ? drawer : sidebar,
    setSidebar: phone ? setDrawer : setSidebar,
    closeDrawer,
  };
}

function NotificationSnoozeOptions() {
  const reminders = useReminders();
  const workspace = useWorkspace();
  const [request, setRequest] = useState<SnoozeRequest | null>(null);
  useEffect(() => reminders?.reminders.onSnoozeOptions(setRequest), [reminders]);
  if (!reminders) return null;

  return (
    <SnoozeOptionsDialog
      request={request}
      title={request ? workspace.task(request.taskId)?.title : undefined}
      onChoose={(selected, choice) => reminders.reminders.chooseSnooze(selected, choice)}
      onClose={(selected) => setRequest((current) => (current === selected ? null : current))}
    />
  );
}

/** The app's frame: sidebar, the page, the task panel, dialogs, and toasts. */
export function Shell({ notices }: { notices: Notices }) {
  const workspace = useWorkspace();
  const navigate = useNavigate();
  const location = useLocation();
  const today = useToday();
  const phone = usePhone();
  const projectMatch = useMatch(path.project);
  const todayMatch = useMatch(path.today);
  const labelMatch = useMatch(path.label);
  const assistantMatch = useMatch(path.assistant);
  const settingsMatch = useMatch(`${path.settings}/*`);
  const { sidebar, setSidebar, closeDrawer } = useSidebarVisibility(phone, location.pathname);
  const [searching, setSearching] = useState<SearchStart | null>(null);
  const details = useRef<ViewDetails | undefined>(undefined);
  const [taskId, setTaskId] = useState<string | null>(null);
  const reminders = useReminders();
  // A notification's Open shows its task.
  useEffect(() => reminders?.reminders.onOpen(setTaskId), [reminders]);
  const [adding, setAdding] = useState<Defaults | null>(null);
  const [help, setHelp] = useState(false);
  const [filterDraft, setFilterDraft] = useState<FilterDraft | null>(null);
  const main = useRef<HTMLElement>(null);
  const [error, setError] = useState<Notice | null>(null);
  const [memoryNotice, setMemoryNotice] = useState(notices.memory);
  const [persistNotice, setPersistNotice] = useState(
    !notices.memory && notices.persistence === "best-effort" && !seen()
  );

  // The theme choice (Settings, Look and feel) applies here and follows the system.
  useEffect(followTheme, []);

  // The shell keeps the same scroll container when the outlet changes pages.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on page changes only
  useLayoutEffect(() => {
    if (main.current) main.current.scrollTop = 0;
  }, [location.pathname]);

  const run = useCallback(
    async (action: () => Promise<unknown>) => {
      try {
        await action();
        setError(null);
        return true;
      } catch (reason) {
        // A failed write already shows as the workspace's error; anything else is a rule the
        // domain rejected.
        if (workspace.getState().error === null) setError({ text: message(reason) });
        log("warn", "web.action.failed", { error: message(reason) });
        return false;
      }
    },
    [workspace]
  );

  const quickAdd = useCallback(
    (defaults?: Defaults) => {
      const projectId = projectMatch?.params.id;
      const label = labelMatch?.params.id;
      setAdding(
        defaults ?? {
          projectId,
          date: todayMatch ? today : undefined,
          labels: label ? [label] : undefined,
        }
      );
    },
    [projectMatch, todayMatch, labelMatch, today]
  );

  // A link may ask to open a task or quick add (`?task=<id>`, `?add=1`, from the widgets).
  useEffect(() => {
    const { task, add, rest } = linkActions(location.search);
    if (!task && !add) return;
    if (task) setTaskId(task);
    if (add) quickAdd();
    navigate({ pathname: location.pathname, search: rest }, { replace: true });
  }, [location.search, location.pathname, quickAdd, navigate]);

  const helper = useHelperReady();
  // A phone searches on a page of its own, with Ask AI as its second tab.
  const openSearch = useCallback(
    (start: SearchStart = {}) => {
      const ask = start.tab === "ask" && helper;
      if (phone) navigate(ask ? path.assistant : path.search, { state: { draft: start.draft } });
      else setSearching(ask ? start : {});
    },
    [phone, helper, navigate]
  );

  const { request: deleteRecords, dialog: deletionDialog } = useDeletion(run);
  const ui = useMemo<Ui>(
    () => ({
      today,
      openTask: setTaskId,
      quickAdd,
      run,
      deleteRecords,
      notify: setError,
      editFilter: (draft?: FilterDraft) => setFilterDraft(draft ?? {}),
      showHelp: () => setHelp(true),
      openSearch,
    }),
    [today, quickAdd, run, deleteRecords, openSearch]
  );

  useShortcuts((action: Action) => {
    if (action.startsWith("view:")) {
      switchView(action.slice("view:".length) as ViewKey);
      return;
    }
    const handlers: Partial<Record<Action, () => void>> = {
      quickAdd: () => quickAdd(),
      help: () => setHelp(true),
      search: () => openSearch(),
      ask: () => openSearch({ tab: "ask" }),
      inbox: () => navigate(path.inbox),
      today: () => navigate(path.today),
      upcoming: () => navigate(path.upcoming),
      filters: () => navigate(path.filters),
      settings: () => navigate(path.settings),
      sidebar: () => setSidebar((value) => !value),
      nextTask: () => stepTask(1),
      previousTask: () => stepTask(-1),
      undo: () =>
        run(async () => {
          await workspace.undo();
          workspace.dismissUndo();
        }),
    };
    handlers[action]?.();
  });

  // The Android back button closes the top overlay, then the drawer, then goes back a screen.
  const drawer = useRef(sidebar);
  drawer.current = phone && sidebar;
  useEffect(
    () =>
      startBack({
        drawer: () => drawer.current,
        closeDrawer,
        back: () => navigate(-1),
        home: () => navigate(path.today, { replace: true }),
      }),
    [closeDrawer, navigate]
  );

  // Escape closes the drawer (dialogs close themselves).
  useEffect(() => {
    if (!phone || !sidebar) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) closeDrawer();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeDrawer, phone, sidebar]);

  // A link to the helper's page opens the dialog on a wide screen.
  useEffect(() => {
    const state = location.state as ChatState | null;
    if (!phone && state?.openAssistant) openSearch({ tab: "ask", draft: state.draft });
  }, [location.state, openSearch, phone]);

  const ask = (task: Task) => {
    setTaskId(null);
    openSearch({ tab: "ask", draft: task.id });
  };

  const dismissPersist = () => {
    setPersistNotice(false);
    try {
      globalThis.localStorage?.setItem(NOTICE_KEY, "seen");
    } catch {
      // Storage is blocked: the notice shows again next time, which is harmless.
    }
  };

  return (
    <UiContext.Provider value={ui}>
      <OpenTaskContext.Provider value={taskId}>
        <DragProvider>
          <div className="flex h-dvh overflow-hidden bg-canvas text-fg">
            <a href="#main" className="skip-link">
              Skip to tasks
            </a>
            {sidebar && (
              <button
                type="button"
                aria-label="Close sidebar"
                tabIndex={-1}
                className="fixed inset-0 z-30 bg-black/40 md:hidden"
                onClick={() => setSidebar(false)}
              />
            )}
            <aside
              id="sidebar"
              className={`drawer fixed inset-y-0 left-0 z-40 w-[min(22rem,92vw)] max-md:rounded-r-3xl md:w-64 md:border-r md:border-line md:bg-sidebar transition-transform duration-200 md:static md:z-auto md:transition-[margin] ${
                sidebar
                  ? "translate-x-0 max-md:shadow-2xl"
                  : "-translate-x-full md:translate-x-0 md:-ml-64"
              }`}
              inert={!sidebar}
            >
              <Sidebar onHide={() => setSidebar(false)} onCloseDrawer={closeDrawer} />
            </aside>
            <div className="relative flex min-w-0 flex-1 flex-col pt-[var(--safe-top)] md:pt-0">
              {!sidebar && (
                <button
                  type="button"
                  className="icon-button absolute top-3 left-2 z-20 max-md:hidden"
                  aria-label="Show Sidebar"
                  aria-expanded={false}
                  aria-controls="sidebar"
                  title={`Show Sidebar (${keyText("Ctrl+\\", isMac())})`}
                  onClick={() => setSidebar(true)}
                >
                  <LuPanelLeft aria-hidden size={18} />
                </button>
              )}
              {memoryNotice && (
                <Banner onDismiss={() => setMemoryNotice(false)}>
                  This browser does not let Taskies store data, so your tasks will be lost when you
                  close or reload this page.
                </Banner>
              )}
              {persistNotice && (
                <Banner onDismiss={dismissPersist}>
                  Your tasks are stored in this browser. Clearing site data for Taskies deletes
                  them.
                </Banner>
              )}
              <PullToSync target={main} />
              <main
                ref={main}
                id="main"
                tabIndex={-1}
                className="min-h-0 flex-1 overflow-y-auto pr-[var(--safe-right)] pl-[var(--safe-left)] focus-visible:outline-none md:p-0"
              >
                <div
                  className={`page w-full px-4 md:px-8 ${sidebar ? "" : "md:pl-14"} ${assistantMatch ? "h-full" : "pb-28 md:pb-16"}`}
                >
                  <Outlet context={details} />
                </div>
              </main>
              <BottomBar
                sidebarOpen={sidebar}
                onToggleSidebar={() => setSidebar((value) => !value)}
                onQuickAdd={settingsMatch || assistantMatch ? undefined : () => quickAdd()}
              />
            </div>
            {/* Phones edit a task on a sheet; wide screens in a panel beside the page. */}
            {phone ? (
              <TaskSheet
                taskId={taskId}
                onClose={() => setTaskId(null)}
                onAsk={helper ? ask : undefined}
              />
            ) : (
              <TaskDetail
                taskId={taskId}
                onClose={() => setTaskId(null)}
                onAsk={helper ? ask : undefined}
              />
            )}
          </div>
        </DragProvider>
        <QuickAddDialog defaults={adding} onClose={() => setAdding(null)} />
        <ShortcutsDialog open={help} onClose={() => setHelp(false)} />
        <FilterEditor draft={filterDraft} onClose={() => setFilterDraft(null)} />
        <SearchDialog
          start={searching}
          onStart={setSearching}
          onClose={() => setSearching(null)}
          view={(snapshot) =>
            assistantView(
              location.pathname,
              snapshot.projects.length === workspace.getState().projects.length
                ? location.search
                : "",
              snapshot,
              details.current,
              hiddenProjects()
            )
          }
        />
        {deletionDialog}
        <NotificationSnoozeOptions />
        <Toasts error={error} onDismissError={() => setError(null)} />
      </OpenTaskContext.Provider>
    </UiContext.Provider>
  );
}
