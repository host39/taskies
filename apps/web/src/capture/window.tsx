// The desktop capture window (`docs/capture.md`): a small centered field the global shortcut
// opens over everything. It runs no workspace of its own; the main window adds the task.

import {
  CAPTURE_EVENT,
  CAPTURED_EVENT,
  type CaptureAnswer,
  type CaptureRequest,
  MAIN_WINDOW,
  OPEN_EVENT,
} from "@web/capture/desktop";
import { newId } from "@web/ids";
import { log } from "@web/logging";
import { type FormEvent, useEffect, useRef, useState } from "react";
import ReactDOM from "react-dom/client";

/** How long to wait for the main window, which may still be starting. */
const ANSWER_WAIT = 5_000;

/** Sends the text to the main window; resolves to whether it became a task. */
async function send(text: string): Promise<boolean> {
  const { emitTo, listen } = await import("@tauri-apps/api/event");
  const request: CaptureRequest = { id: newId(), text, at: Date.now() };
  let answer: (saved: boolean) => void = () => undefined;
  const answered = new Promise<boolean>((resolve) => {
    answer = resolve;
  });
  const unlisten = await listen<CaptureAnswer>(CAPTURED_EVENT, ({ payload }) => {
    if (payload.id === request.id) answer(payload.saved);
  });
  const timer = setTimeout(() => answer(false), ANSWER_WAIT);
  try {
    await emitTo(MAIN_WINDOW, CAPTURE_EVENT, request);
    return await answered;
  } finally {
    clearTimeout(timer);
    unlisten();
  }
}

async function hide(): Promise<void> {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().hide();
}

/** The field: Enter adds the task and closes the window, Escape closes it. */
export function CaptureWindow() {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let stop: (() => void) | undefined;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen(OPEN_EVENT, () => {
          setFailed(false);
          input.current?.focus();
          input.current?.select();
        })
      )
      .then((unlisten) => {
        stop = unlisten;
      })
      .catch((error: unknown) =>
        log("warn", "web.capture.listen.failed", { error: String(error) })
      );
    return () => stop?.();
  }, []);

  const close = () => {
    hide().catch((error: unknown) =>
      log("warn", "web.capture.hide.failed", { error: String(error) })
    );
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const title = text.trim();
    if (!title || saving) return;
    setSaving(true);
    setFailed(false);
    const saved = await send(title).catch((error: unknown) => {
      log("warn", "web.capture.send.failed", { error: String(error) });
      return false;
    });
    setSaving(false);
    if (!saved) {
      setFailed(true);
      return;
    }
    setText("");
    close();
  };

  return (
    <form className="capture-window" onSubmit={submit}>
      <input
        ref={input}
        className="capture-input"
        aria-label="Add a task"
        placeholder="Add a task, like Call Sam tomorrow p1"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") close();
        }}
        // biome-ignore lint/a11y/noAutofocus: the window exists only to type into this field.
        autoFocus
        readOnly={saving}
      />
      {failed && (
        <p className="capture-error" role="alert">
          The task was not saved. Try again, or open Taskies.
        </p>
      )}
    </form>
  );
}

/** Renders the capture window into `root`. */
export function startCapture(root: HTMLElement): void {
  ReactDOM.createRoot(root).render(<CaptureWindow />);
}
