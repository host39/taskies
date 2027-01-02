import type { Account } from "@taskies/wasm";
import type { VaultHeader } from "@taskies/wasm/crypto";
import { Field } from "@web/components/Accounts/Field";
import { QrCode } from "@web/components/Accounts/QrCode";
import { useReauth } from "@web/components/Accounts/useReauth";
import { useStepped } from "@web/components/Accounts/useVaultAuthorization";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefButton } from "@web/components/Settings/Pref";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { confirmed } from "@web/sync/auth";
import type { PendingVaultTransfer } from "@web/sync/engine";
import { useSync } from "@web/sync/hooks";
import { SyncError } from "@web/sync/types";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { LuQrCode } from "react-icons/lu";

function Frame({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose(): void;
}) {
  return (
    <Dialog open label={title} onClose={onClose} className="md:w-[min(32rem,calc(100vw-2rem))]">
      <div className="space-y-3 p-5">
        <h2 className="text-base font-bold">{title}</h2>
        {children}
      </div>
    </Dialog>
  );
}

function Problem({ error }: { error: string | null }) {
  return error ? <StatusNotice tone="error">{error}</StatusNotice> : null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "The device transfer could not finish.";
}

export function ReceiveVault({
  begin,
  onClose,
}: {
  begin(): Promise<PendingVaultTransfer>;
  onClose(): void;
}) {
  const [pending, setPending] = useState<PendingVaultTransfer>();
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const live = useRef(false);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    if (!pending) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const fail = (text: string) => {
      setProblem(text);
      setPending(undefined);
    };
    const collect = async () => {
      if (Date.now() >= pending.expiresAt) {
        fail("This code expired. Create a new code to try again.");
        return;
      }
      const done = await pending.collect();
      if (!active) return;
      if (done) onClose();
      else check();
    };
    const retry = (error: unknown) => {
      if (!active) return;
      if (error instanceof SyncError && error.retryAfter) {
        check(Math.max(3000, error.retryAfter));
      } else {
        fail(message(error));
      }
    };
    const check = (delay = 3000) => {
      const remaining = Math.max(0, pending.expiresAt - Date.now());
      timer = setTimeout(() => void collect().catch(retry), Math.min(delay, remaining));
    };
    check();
    return () => {
      active = false;
      clearTimeout(timer);
      pending.close();
    };
  }, [pending, onClose]);

  useEffect(() => {
    if (!retryAt) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAt) setRetryAt(0);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);

  const start = async () => {
    setBusy(true);
    setProblem(null);
    setCopied(false);
    try {
      const transfer = await begin();
      if (live.current) setPending(transfer);
      else transfer.close();
    } catch (error) {
      if (!live.current) return;
      if (error instanceof SyncError && error.retryAfter) {
        const current = Date.now();
        setNow(current);
        setRetryAt(current + error.retryAfter);
      }
      setProblem(message(error));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const seconds = Math.max(0, Math.ceil((retryAt - now) / 1000));
  return (
    <Frame title="Open From Another Device" onClose={onClose}>
      <p className="text-sm">
        On a device that can already open this account, choose{" "}
        <strong>Approve Another Device</strong> in the encryption settings.
      </p>
      {pending && (
        <>
          <QrCode key={pending.expiresAt} label="Device Transfer QR Code" value={pending.code} />
          <p role="status" className="text-center text-sm text-muted">
            Waiting for Approval
          </p>
          <details className="space-y-2 text-sm">
            <summary className="cursor-pointer">Use a Transfer Code Instead</summary>
            <p>Enter this code on the other device. Only use devices you control.</p>
            <textarea
              className="w-full resize-none rounded-md border border-line bg-canvas p-2 font-mono text-sm"
              aria-label="Device Transfer Code"
              value={pending.code}
              readOnly
              rows={3}
            />
            {navigator.clipboard && (
              <button
                type="button"
                className="secondary-button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(pending.code);
                    setCopied(true);
                  } catch {
                    setProblem("Select the code to copy it.");
                  }
                }}
              >
                {copied ? "Copied" : "Copy Code"}
              </button>
            )}
          </details>
        </>
      )}
      <Problem error={problem} />
      <div className="sheet-actions pt-1">
        <button type="button" className="secondary-button" onClick={onClose}>
          Cancel
        </button>
        {!pending && (
          <button
            type="button"
            className="primary-button"
            disabled={busy || seconds > 0}
            onClick={() => void start()}
          >
            {busy ? "Creating Code…" : seconds > 0 ? `Try Again in ${seconds}s` : "Create Code"}
          </button>
        )}
      </div>
    </Frame>
  );
}

type Detector = new (options: {
  formats: string[];
}) => {
  detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]>;
};

function cameraDetector(): Detector | undefined {
  return (globalThis as typeof globalThis & { BarcodeDetector?: Detector }).BarcodeDetector;
}

function ScanCode({
  onScan,
  onError,
}: {
  onScan(code: string): void;
  onError(message: string): void;
}) {
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const Detector = cameraDetector();
    const element = video.current;
    if (!Detector || !element) return;
    let active = true;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const scan = async () => {
      const detector = new Detector({ formats: ["qr_code"] });
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      if (!active) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      element.srcObject = stream;
      await element.play();
      const check = async () => {
        if (!active) return;
        const [code] = await detector.detect(element);
        if (!active) return;
        if (code) onScan(code.rawValue);
        else timer = setTimeout(() => void check().catch(failed), 300);
      };
      await check();
    };
    const failed = () => {
      if (active) onError("Camera scanning is unavailable. Enter the transfer code instead.");
    };
    void scan().catch(failed);
    return () => {
      active = false;
      clearTimeout(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
      element.srcObject = null;
    };
  }, [onError, onScan]);

  return <video ref={video} className="max-h-56 w-full rounded-lg bg-canvas" muted playsInline />;
}

export function ApproveVault({
  approve,
  onClose,
}: {
  approve(code: string): Promise<void>;
  onClose(): void;
}) {
  const id = useId();
  const [code, setCode] = useState("");
  const [scanning, setScanning] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const scanned = useCallback((value: string) => {
    setCode(value);
    setConfirmed(false);
    setScanning(false);
  }, []);
  const scanFailed = useCallback((error: string) => {
    setProblem(error);
    setScanning(false);
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!confirmed || !code.trim() || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await approve(code);
      setCode("");
      setDone(true);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame title="Approve Another Device" onClose={busy ? () => undefined : onClose}>
      {done ? (
        <>
          <p role="status" className="text-sm">
            Device approved. Return to the other device.
          </p>
          <div className="sheet-actions pt-1">
            <button type="button" className="primary-button" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <form className="space-y-3" onSubmit={submit}>
          <p className="text-sm">
            In the encryption settings on the device you want to open, create a transfer code.
          </p>
          {!scanning && cameraDetector() && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setProblem(null);
                setScanning(true);
              }}
            >
              Scan QR Code
            </button>
          )}
          {scanning && <ScanCode onScan={scanned} onError={scanFailed} />}
          <Field id={id} label="Transfer Code">
            <textarea
              id={id}
              className="w-full resize-none rounded-md border border-line bg-canvas p-2 font-mono text-sm"
              autoComplete="off"
              rows={3}
              maxLength={1024}
              spellCheck={false}
              value={code}
              disabled={busy}
              onChange={(event) => {
                setCode(event.target.value);
                setConfirmed(false);
              }}
            />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            I control the device showing this code.
          </label>
          <Problem error={problem} />
          <div className="sheet-actions pt-1">
            <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={busy || !confirmed || !code.trim()}
            >
              {busy ? "Approving…" : "Approve Device"}
            </button>
          </div>
        </form>
      )}
    </Frame>
  );
}

export function DeviceTransfer({
  account,
  header,
  locked,
  unlocked,
}: {
  account: Account;
  header: VaultHeader | undefined;
  locked: boolean;
  unlocked: boolean;
}) {
  const sync = useSync();
  const [mode, setMode] = useState<"receive" | "approve" | null>(null);
  const close = useCallback(() => setMode(null), []);
  const transfer = useStepped(account);
  const reauth = useReauth(account.url, sync?.secret(account.id) ?? "");
  if (!sync) return null;
  const canReceive = locked && header && !header.slots.some((slot) => slot.kind === "server");
  return (
    <>
      {canReceive && (
        <PrefButton
          icon={<LuQrCode aria-hidden size={24} />}
          title="Open From Another Device"
          summary="Use another device that can already open this account."
          onClick={() => setMode("receive")}
        />
      )}
      {unlocked && (
        <PrefButton
          icon={<LuQrCode aria-hidden size={24} />}
          title="Approve Another Device"
          summary="Open this account on another device you control."
          onClick={() => setMode("approve")}
        />
      )}
      {mode === "receive" && (
        <>
          <ReceiveVault
            begin={() => transfer.step(() => sync.beginVaultTransfer(account.id))}
            onClose={close}
          />
          {transfer.dialog}
        </>
      )}
      {mode === "approve" && (
        <>
          <ApproveVault
            approve={(code) =>
              confirmed(reauth.confirm, () =>
                transfer.step(() => sync.approveVaultTransfer(account.id, code))
              )
            }
            onClose={close}
          />
          {transfer.dialog}
          {reauth.dialog}
        </>
      )}
    </>
  );
}
