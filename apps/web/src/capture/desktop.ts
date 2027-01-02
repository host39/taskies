// Desktop quick capture (`docs/capture.md`): the capture window (`capture/window.tsx`) sends the
// typed text to the main window, which runs the workspace, adds the task, and answers so the
// capture window can close.

import { addCaptured, type Captured } from "@web/capture/capture";
import { log } from "@web/logging";
import type { Workspace } from "@web/workspace/workspace";

/** The capture window's label (`apps/dca/src/capture.rs`). */
export const CAPTURE_WINDOW = "capture";
/** The main window's label. */
export const MAIN_WINDOW = "main";

/** Capture window to main window: text to add. */
export const CAPTURE_EVENT = "capture";
/** Main window to capture window: whether the text became a task. */
export const CAPTURED_EVENT = "captured";
/** The app to the capture window: it was shown again, so clear it and focus the field. */
export const OPEN_EVENT = "capture-open";

export type CaptureRequest = Captured & { id: string };
export type CaptureAnswer = { id: string; saved: boolean };

const pending = new WeakMap<Workspace, Map<string, Promise<CaptureAnswer>>>();

export function answerCapture(
  workspace: Workspace,
  request: CaptureRequest
): Promise<CaptureAnswer> {
  const requests = pending.get(workspace) ?? new Map<string, Promise<CaptureAnswer>>();
  pending.set(workspace, requests);
  const existing = requests.get(request.id);
  if (existing) return existing;
  const answer = saveCapture(workspace, request).finally(() => requests.delete(request.id));
  requests.set(request.id, answer);
  return answer;
}

/** Adds the text from the capture window as a task and says whether it did. */
async function saveCapture(workspace: Workspace, request: CaptureRequest): Promise<CaptureAnswer> {
  try {
    const added = await addCaptured(workspace, [request]);
    return { id: request.id, saved: added > 0 };
  } catch (error) {
    log("warn", "web.capture.add.failed", { error: String(error) });
    return { id: request.id, saved: false };
  }
}

/** In the main window: adds what the capture window sends. Returns a stop function. */
export async function listenCaptures(workspace: Workspace): Promise<() => void> {
  const { emitTo, listen } = await import("@tauri-apps/api/event");
  return listen<CaptureRequest>(CAPTURE_EVENT, async ({ payload }) => {
    const answer = await answerCapture(workspace, payload);
    await emitTo(CAPTURE_WINDOW, CAPTURED_EVENT, answer);
  });
}
