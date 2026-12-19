import { useAssistant } from "@web/assistant/hooks";
import { CONFIG_FILE_LIMIT } from "@web/assistant/providers";
import { ProviderError } from "@web/assistant/types";
import { PrefBlock, PrefButton, PrefGroup, Prefs } from "@web/components/Settings/Pref";
import { useRef, useState } from "react";
import { LuFileUp } from "react-icons/lu";

const GUIDE = "https://github.com/host39/taskies/blob/main/docs/assistant.md#configuration-file";

type Result = { success: boolean; message: string };

/** An OS file chooser is the same entry point in the browser and native apps. */
export function DeviceConfigSettings() {
  const providers = useAssistant()?.providers;
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const choose = async (file: File | undefined) => {
    if (!providers || !file) return;
    setBusy(true);
    setResult(null);
    try {
      if (file.size > CONFIG_FILE_LIMIT)
        throw new ProviderError("Choose a JSON file no larger than 64 KiB.");
      await providers.importFile(await file.text());
      setResult({ success: true, message: "Configuration applied to this device." });
    } catch (error) {
      const message =
        error instanceof ProviderError ? error.message : "Could not load the configuration file.";
      setResult({ success: false, message });
    } finally {
      setBusy(false);
    }
  };

  const savedProblem = providers?.error();
  const status = result ?? (savedProblem ? { success: false, message: savedProblem } : null);
  return (
    <Prefs>
      <PrefGroup label="Device Configuration">
        <PrefButton
          icon={<LuFileUp aria-hidden size={24} />}
          title={busy ? "Reading Configuration…" : "Choose Configuration File"}
          summary="JSON file applied to this device only"
          disabled={!providers || busy}
          onClick={() => input.current?.click()}
        />
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          aria-label="Configuration JSON file"
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            void choose(file);
          }}
        />
        <PrefBlock>
          <a
            href={GUIDE}
            target="_blank"
            rel="noreferrer"
            className="text-sm text-accent-text underline"
          >
            Configuration file guide
          </a>
          {status && (
            <p role={status.success ? "status" : "alert"} className="text-sm">
              {status.message}
            </p>
          )}
        </PrefBlock>
      </PrefGroup>
    </Prefs>
  );
}
