import type { Account } from "@taskies/wasm";
import { invoke } from "@tauri-apps/api/core";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { newId } from "@web/ids";
import { log } from "@web/logging";
import { isAndroid, isNative } from "@web/native";
import { useEffect, useId, useState } from "react";

type CaptureProtection = "pending" | "ready" | "failed";

function useCaptureProtection(): CaptureProtection {
  const androidApp = isNative() && isAndroid();
  const [protection, setProtection] = useState<CaptureProtection>(androidApp ? "pending" : "ready");
  useEffect(() => {
    if (!androidApp) return;
    const lease = newId();
    let open = true;
    const protect = (enabled: boolean) =>
      invoke<void>("plugin:credentials|recovery_screen", { lease, enabled });
    const close = () => {
      if (!open) return;
      open = false;
      void protect(false).catch(() => log("warn", "web.recovery.screen.release-failed"));
    };
    void protect(true).then(
      () => {
        if (open) setProtection("ready");
      },
      () => {
        if (open) setProtection("failed");
      }
    );
    const pageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) close();
    };
    window.addEventListener("pagehide", pageHide);
    return () => {
      window.removeEventListener("pagehide", pageHide);
      close();
    };
  }, [androidApp]);
  return protection;
}

export function RecoveryKey({
  account,
  recovery,
  saved,
  onSaved,
}: {
  account: Account;
  recovery: string;
  saved: boolean;
  onSaved: (saved: boolean) => void;
}) {
  const protection = useCaptureProtection();
  const id = useId();
  if (protection === "pending") {
    return <StatusNotice tone="loading" title="Preparing Recovery Key Display" />;
  }
  if (protection === "failed") {
    return (
      <StatusNotice tone="error" title="Could Not Protect the Recovery Key Display">
        Close this dialog and try again.
      </StatusNotice>
    );
  }
  const download = () => {
    const text = `Taskies recovery key for ${account.name} (${account.url})\n\n${recovery}\n`;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    link.download = "taskies-recovery-key.txt";
    link.click();
    // Revoking immediately can cancel the download.
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  return (
    <>
      <output
        aria-label="Recovery Key"
        className="block select-all rounded-lg bg-hover p-3 text-center font-mono text-sm break-all"
      >
        {recovery}
      </output>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="secondary-button"
          onClick={() => void navigator.clipboard?.writeText(recovery)}
        >
          Copy
        </button>
        <button type="button" className="secondary-button" onClick={download}>
          Download as a File
        </button>
      </div>
      <div className="flex items-start gap-2 text-sm">
        <input
          id={id}
          type="checkbox"
          checked={saved}
          onChange={(event) => onSaved(event.target.checked)}
          className="mt-1"
          data-autofocus
        />
        <label htmlFor={id}>I saved my recovery key somewhere safe.</label>
      </div>
    </>
  );
}
