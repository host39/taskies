import type { Task } from "@taskies/wasm";
import { hiddenProjects } from "@web/assistant/assistant";
import { useHelperReady } from "@web/assistant/hooks";
import { assistantView, type ViewDetails } from "@web/assistant/view";
import { startBack } from "@web/back";
import { Chat, type ChatState } from "@web/components/Assistant/Chat";
import { askText } from "@web/components/Assistant/items";
import { Banner } from "@web/components/Banner/Banner";
import { DragProvider } from "@web/components/Drag/DragProvider";
import { FilterEditor } from "@web/components/Filters/FilterEditor";
import { QuickAddDialog } from "@web/components/QuickAdd/QuickAddDialog";
import {
  type Defaults,
  type FilterDraft,
  message,
  type Notice,
  type Ui,
  UiContext,
} from "@web/components/Shell/ui";
import { usePhone } from "@web/components/Shell/usePhone";
import { useShortcuts } from "@web/components/Shell/useShortcuts";
import { useToday } from "@web/components/Shell/useToday";
import { ShortcutsDialog } from "@web/components/Shortcuts/ShortcutsDialog";
import { Sidebar } from "@web/components/Sidebar/Sidebar";
import { TaskDetail } from "@web/components/TaskDetail/TaskDetail";
import { TaskSheet } from "@web/components/TaskSheet/TaskSheet";
import { Toasts } from "@web/components/Toast/Toasts";
import { BottomBar } from "@web/components/TopBar/BottomBar";
import { PullToSync } from "@web/components/TopBar/PullToSync";
import { TopBar } from "@web/components/TopBar/TopBar";
import { log } from "@web/logging";
import { useReminders } from "@web/reminders/hooks";
import path, { linkActions } from "@web/routes/path";
import type { Action } from "@web/shortcuts";
import type { Persistence } from "@web/store/persist";
import { followTheme } from "@web/theme";
import { useWorkspace } from "@web/workspace/hooks";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Outlet, useLocation, useMatch, useNavigate } from "react-router-dom";

/** What the app learned while opening storage, shown as notices. */
export type Notices = {
  /** IndexedDB failed to open: tasks live in memory only. */
  memory: boolean;
  persistence: Persistence;
};

const NOTICE_KEY = "taskies.notice.best-effort";
const DESKTOP = "(min-width: 768px)";

function wide(): boolean {
  return globalThis.matchMedia?.(DESKTOP).matches ?? true;
}

function seen(): boolean {
  try {
    return globalThis.localStorage?.getItem(NOTICE_KEY) === "seen";
  } catch {
    return false;
  }
}

/** The app's frame: sidebar, top bar, the page, the task panel, dialogs, and toasts. */
export function Shell({ notices }: { notices: Notices }) {
  const workspace = useWorkspace();
  const navigate = useNavigate();
  const location = useLocation();
  const today = useToday();
  const phone = usePhone();
  const projectMatch = useMatch(path.project);
  const todayMatch = useMatch(path.today);
  const labelMatch = useMatch(path.label);
  const calendarMatch = useMatch(path.calendar);
  const assistantMatch = useMatch(path.assistant);
  const settingsMatch = useMatch(`${path.settings}/*`);
  const [sidebar, setSidebar] = useState(wide);
  const [assistant, setAssistant] = useState<ChatState | null>(null);
  const details = useRef<ViewDetails | undefined>(undefined);
  const [taskId, setTaskId] = useState<string | null>(null);
  const reminders = useReminders();
  // A notification's Open shows its task.
  useEffect(() => reminders?.reminders.onOpen(setTaskId), [reminders]);
  const [adding, setAdding] = useState<Defaults | null>(null);
  const [help, setHelp] = useState(false);
  const [filterDraft, setFilterDraft] = useState<FilterDraft | null>(null);
  const search = useRef<HTMLInputElement>(null);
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

  // On a phone the sidebar is a drawer: close it after moving to another page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on every navigation
  useEffect(() => {
    if (!wide()) setSidebar(false);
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

  const ui = useMemo<Ui>(
    () => ({
      today,
      openTask: setTaskId,
      quickAdd,
      run,
      notify: setError,
      editFilter: (draft?: FilterDraft) => setFilterDraft(draft ?? {}),
      showHelp: () => setHelp(true),
    }),
    [today, quickAdd, run]
  );

  useShortcuts((action: Action) => {
    const handlers: Record<Action, () => void> = {
      quickAdd: () => quickAdd(),
      help: () => setHelp(true),
      search: () => search.current?.focus(),
      inbox: () => navigate(path.inbox),
      today: () => navigate(path.today),
      upcoming: () => navigate(path.upcoming),
      calendar: () => navigate(path.calendar),
      sidebar: () => setSidebar((value) => !value),
      undo: () =>
        run(async () => {
          await workspace.undo();
          workspace.dismissUndo();
        }),
    };
    handlers[action]();
  });

  // The Android back button closes the top overlay, then the drawer, then goes back a screen.
  const drawer = useRef(sidebar);
  drawer.current = sidebar && !wide();
  useEffect(
    () =>
      startBack({
        drawer: () => drawer.current,
        closeDrawer: () => setSidebar(false),
        back: () => navigate(-1),
        home: () => navigate(path.inbox, { replace: true }),
      }),
    [navigate]
  );

  // Escape closes the drawer (dialogs close themselves).
  useEffect(() => {
    if (!sidebar) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !wide() && !document.querySelector("dialog[open]")) {
        setSidebar(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebar]);

  const helper = useHelperReady();
  const helperOpen = helper && assistant !== null && !phone && !assistantMatch;
  const openHelper = useCallback((draft: ChatState) => {
    if (globalThis.matchMedia?.("(max-width: 1099px)").matches) setSidebar(false);
    setAssistant(draft);
  }, []);

  useEffect(() => {
    const state = location.state as ChatState | null;
    if (!phone && state?.openAssistant) openHelper(state);
  }, [location.state, openHelper, phone]);

  const ask = (task: Task) => {
    setTaskId(null);
    const state = { draft: askText(task) };
    if (phone) navigate(path.assistant, { state });
    else openHelper(state);
  };

  useEffect(() => {
    if (!helperOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) {
        setAssistant(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [helperOpen]);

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
            className={`drawer fixed inset-y-0 left-0 z-40 w-[min(22rem,92vw)] max-md:rounded-r-3xl max-md:shadow-2xl md:w-72 md:border-r md:border-line md:bg-sidebar transition-transform duration-200 md:static md:z-auto md:transition-[margin] ${
              sidebar ? "translate-x-0" : "-translate-x-full md:translate-x-0 md:-ml-72"
            }`}
            inert={!sidebar}
          >
            <Sidebar />
          </aside>
          <div className="flex min-w-0 flex-1 flex-col pt-[var(--safe-top)] md:pt-0">
            <TopBar
              sidebarOpen={sidebar}
              onToggleSidebar={() => setSidebar((value) => !value)}
              onQuickAdd={() => quickAdd()}
              search={search}
              helperOpen={helperOpen}
              onToggleHelper={
                helper ? () => (helperOpen ? setAssistant(null) : openHelper({})) : undefined
              }
            />
            {memoryNotice && (
              <Banner onDismiss={() => setMemoryNotice(false)}>
                This browser does not let Taskies store data, so your tasks will be lost when you
                close or reload this page.
              </Banner>
            )}
            {persistNotice && (
              <Banner onDismiss={dismissPersist}>
                Your tasks are stored in this browser. Clearing site data for Taskies deletes them.
              </Banner>
            )}
            <PullToSync target={main} />
            <main
              ref={main}
              id="main"
              tabIndex={-1}
              className="min-h-0 focus-visible:outline-none flex-1 overflow-y-auto pr-[var(--safe-right)] pb-[calc(4.5rem+var(--safe-bottom))] pl-[var(--safe-left)] md:p-0"
            >
              <div
                className={`page mx-auto w-full px-5 md:px-10 ${calendarMatch ? "max-w-[1200px]" : "max-w-[800px]"} ${assistantMatch ? "h-full" : "pb-32"}`}
              >
                <Outlet context={details} />
              </div>
            </main>
          </div>
          {helperOpen && (
            <aside
              className="hidden min-h-0 w-[min(22rem,38vw)] shrink-0 flex-col border-l border-line bg-canvas px-4 md:flex xl:w-[25rem]"
              aria-label="AI Helper"
              id="assistant-sidebar"
            >
              <Chat
                draft={assistant ?? undefined}
                view={() =>
                  assistantView(
                    location.pathname,
                    location.search,
                    workspace.getState(),
                    details.current,
                    hiddenProjects()
                  )
                }
                onClose={() => setAssistant(null)}
              />
            </aside>
          )}
        </div>
        <BottomBar
          sidebarOpen={sidebar}
          onToggleSidebar={() => setSidebar((value) => !value)}
          onQuickAdd={settingsMatch || assistantMatch ? undefined : () => quickAdd()}
        />
      </DragProvider>
      {/* Phones edit a task on a full screen sheet; wider screens in the panel. */}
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
      <QuickAddDialog defaults={adding} onClose={() => setAdding(null)} />
      <ShortcutsDialog open={help} onClose={() => setHelp(false)} />
      <FilterEditor draft={filterDraft} onClose={() => setFilterDraft(null)} />
      <Toasts error={error} onDismissError={() => setError(null)} />
    </UiContext.Provider>
  );
}
