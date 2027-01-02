import type { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { CAPTURED_EVENT, type CaptureRequest } from "@web/capture/desktop";
import { startCapture } from "@web/capture/window";

const root = document.getElementById("root");
if (!root) throw new Error("Missing capture fixture root");

const result = document.createElement("output");
result.id = "capture-result";
document.body.append(result);
let sent = 0;
let hidden = 0;
const report = () => {
  result.dataset.sent = String(sent);
  result.dataset.hidden = String(hidden);
};
report();

mockWindows("capture", "main");
mockIPC(
  (command) => {
    if (command === "plugin:window|hide") {
      hidden += 1;
      report();
    }
  },
  { shouldMockEvents: true }
);
const internals = (
  window as unknown as Window & { __TAURI_INTERNALS__: { invoke: typeof tauriInvoke } }
).__TAURI_INTERNALS__;
const invoke = internals.invoke;
internals.invoke = async (command, args, options) => {
  if (command !== "plugin:event|emit_to" || !args || !("payload" in args)) {
    return invoke(command, args, options);
  }
  const request = args.payload as CaptureRequest;
  sent += 1;
  report();
  if (sent > 1) {
    await emit(CAPTURED_EVENT, { id: request.id, saved: sent > 2 });
  }
  return invoke(command, args, options);
};
startCapture(root);
