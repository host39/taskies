import type { Account } from "@taskies/wasm";
import type { CreatedKeyring } from "@taskies/wasm/crypto";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefBlock, PrefButton, PrefGroup, PrefItem } from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { useSync, useSyncState } from "@web/sync/hooks";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { LuKeyRound, LuLock, LuLockOpen, LuShieldCheck } from "react-icons/lu";

/** Matches `kdf::MIN_PASSPHRASE` in `taskies-crypto`, which refuses shorter ones itself. */
const MIN_LENGTH = 12;

type Mode = "enable" | "disable" | "passphrase" | "unlock";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Settings, Accounts: end-to-end encryption of one Taskies account (`docs/e2ee.md`). Shows
 * whether it is on and whether this device is unlocked, and turns it on or off, changes the
 * passphrase, and unlocks. Nothing secret is shown after the recovery key step.
 */
export function Encryption({ account }: { account: Account }) {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const { run } = useUi();
  const [mode, setMode] = useState<Mode | null>(null);
  if (!sync) return null;
  const { enabled, unlocked } = sync.encryption(account.id);
  const locked = enabled && (!unlocked || status[account.id]?.status === "locked");
  const caldav = accounts.find((other) => other.kind === "caldav");
  const close = () => setMode(null);

  return (
    <PrefGroup title="End-to-end encryption">
      <PrefItem
        icon={enabled ? <LuLock aria-hidden size={24} /> : <LuLockOpen aria-hidden size={24} />}
        title={!enabled ? "Off" : locked ? "On, locked on this device" : "On"}
        summary={
          enabled
            ? "Records and files are encrypted on your devices; the server stores only ciphertext. AI tools on the server (MCP) cannot read them."
            : "Encrypt records and files on your devices so the server cannot read them."
        }
      />
      {!enabled && (
        <PrefButton
          icon={<LuShieldCheck aria-hidden size={24} />}
          tone="accent"
          title="Turn on"
          aria-label={`Turn on encryption for ${account.name}`}
          onClick={() => setMode("enable")}
        />
      )}
      {locked && (
        <PrefButton
          icon={<LuKeyRound aria-hidden size={24} />}
          tone="accent"
          title="Unlock"
          aria-label={`Unlock ${account.name}`}
          onClick={() => setMode("unlock")}
        />
      )}
      {enabled && !locked && (
        <>
          <PrefButton
            icon={<LuKeyRound aria-hidden size={24} />}
            title="Change passphrase"
            onClick={() => setMode("passphrase")}
          />
          <PrefButton
            icon={<LuLockOpen aria-hidden size={24} />}
            tone="danger"
            title="Turn off"
            aria-label={`Turn off encryption for ${account.name}`}
            onClick={() => setMode("disable")}
          />
        </>
      )}
      {mode === "enable" && caldav && (
        <PrefBlock>
          <p className="text-sm" role="alert">
            Remove the CalDAV account {caldav.name} first: CalDAV apps cannot read encrypted data.
            Its projects stay on this device as local projects.
          </p>
          <div className="pref-actions">
            <button type="button" className="secondary-button" onClick={close}>
              Cancel
            </button>
            <button
              type="button"
              className="danger-button"
              onClick={() => run(() => sync.removeAccount(caldav.id, true))}
            >
              Remove {caldav.name} and keep its projects
            </button>
          </div>
        </PrefBlock>
      )}
      <EnableDialog open={mode === "enable" && !caldav} account={account} onClose={close} />
      <DisableDialog open={mode === "disable"} account={account} onClose={close} />
      <ChangeDialog open={mode === "passphrase"} account={account} onClose={close} />
      <UnlockDialog open={mode === "unlock"} account={account} onClose={close} />
    </PrefGroup>
  );
}

/** A dialog frame with a heading, the form, and an inline error. */
function Frame({
  open,
  label,
  onClose,
  children,
}: {
  open: boolean;
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={label}
      className="md:w-[min(32rem,calc(100vw-2rem))]"
    >
      <div className="space-y-3 p-5">
        <h2 className="text-base font-bold">{label}</h2>
        {children}
      </div>
    </Dialog>
  );
}

function Problem({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="text-sm text-overdue">
      {text}
    </p>
  ) : null;
}

/** A new passphrase, typed twice. */
function NewPassphrase({
  label = "Encryption passphrase",
  value,
  again,
  onChange,
}: {
  label?: string;
  value: string;
  again: string;
  onChange: (value: string, again: string) => void;
}) {
  const id = useId();
  return (
    <>
      <div>
        <label htmlFor={`${id}-one`} className="field-label">
          {label}
        </label>
        <input
          id={`${id}-one`}
          type="password"
          required
          minLength={MIN_LENGTH}
          autoComplete="new-password"
          className="text-field"
          value={value}
          onChange={(event) => onChange(event.target.value, again)}
          data-autofocus
        />
        <p className="mt-1 text-xs text-muted">
          At least {MIN_LENGTH} characters, different from your sign-in password. A password manager
          can make and keep one.
        </p>
      </div>
      <div>
        <label htmlFor={`${id}-two`} className="field-label">
          Type it again
        </label>
        <input
          id={`${id}-two`}
          type="password"
          required
          autoComplete="new-password"
          className="text-field"
          value={again}
          onChange={(event) => onChange(value, event.target.value)}
        />
      </div>
    </>
  );
}

/** The passphrase problem to show before submitting, if any. */
function check(value: string, again: string): string | null {
  if ([...value].length < MIN_LENGTH) {
    return `The passphrase must have at least ${MIN_LENGTH} characters.`;
  }
  return value === again ? null : "The two passphrases differ.";
}

function EnableDialog({
  open,
  account,
  onClose,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
}) {
  const sync = useSync();
  const [value, setValue] = useState("");
  const [again, setAgain] = useState("");
  const [created, setCreated] = useState<CreatedKeyring | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const savedId = useId();

  const reset = () => {
    setValue("");
    setAgain("");
    setCreated(null);
    setSaved(false);
    setProblem(null);
    onClose();
  };

  const prepare = async (event: FormEvent) => {
    event.preventDefault();
    const wrong = check(value, again);
    if (wrong || !sync) return setProblem(wrong);
    setBusy(true);
    try {
      setCreated(await sync.prepareEncryption(account.id, value));
      setProblem(null);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (event: FormEvent) => {
    event.preventDefault();
    if (!created || !saved || !sync) return;
    setBusy(true);
    try {
      await sync.enableEncryption(account.id, created);
      reset();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  const download = () => {
    if (!created) return;
    const text = `Taskies recovery key for ${account.name} (${account.url})\n\n${created.recovery}\n`;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    link.download = "taskies-recovery-key.txt";
    link.click();
    // Revoked once the browser has started the download; revoking at once can cancel it.
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };

  return (
    <Frame open={open} label={`Turn on encryption for ${account.name}`} onClose={reset}>
      {!created ? (
        <form onSubmit={prepare} className="space-y-3">
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
            <li>
              Your devices encrypt every record and file before sending them. The server sees only
              ids, dates of changes and sizes.
            </li>
            <li>AI tools connected to the server (MCP) stop working for this account.</li>
            <li>
              CalDAV accounts cannot be used while encryption is on. Update the app on every device
              first: older versions cannot read encrypted data.
            </li>
            <li>
              If you forget the passphrase and lose the recovery key, nobody can decrypt your data,
              not even the server's operator.
            </li>
          </ul>
          <NewPassphrase
            value={value}
            again={again}
            onChange={(one, two) => {
              setValue(one);
              setAgain(two);
            }}
          />
          <Problem text={problem} />
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" className="secondary-button" onClick={reset}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? "Making keys..." : "Continue"}
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={confirm} className="space-y-3">
          <p className="text-sm">
            This is your recovery key. It unlocks your data if you forget the passphrase. It is
            shown only now: print it, or keep it in a password manager.
          </p>
          <output
            aria-label="Recovery key"
            className="block select-all rounded-lg bg-hover p-3 text-center font-mono text-sm break-all"
          >
            {created.recovery}
          </output>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="secondary-button"
              onClick={() => void navigator.clipboard?.writeText(created.recovery)}
            >
              Copy
            </button>
            <button type="button" className="secondary-button" onClick={download}>
              Download as a file
            </button>
          </div>
          <div className="flex items-start gap-2 text-sm">
            <input
              id={savedId}
              type="checkbox"
              checked={saved}
              onChange={(event) => setSaved(event.target.checked)}
              className="mt-1"
              data-autofocus
            />
            <label htmlFor={savedId}>I saved my recovery key somewhere safe.</label>
          </div>
          <Problem text={problem} />
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" className="secondary-button" onClick={reset}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={!saved || busy}>
              {busy ? "Encrypting..." : "Turn on encryption"}
            </button>
          </div>
        </form>
      )}
    </Frame>
  );
}

function DisableDialog({
  open,
  account,
  onClose,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
}) {
  const sync = useSync();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();
  const matches = typed.trim() === account.name;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!matches || !sync) return;
    setBusy(true);
    try {
      await sync.disableEncryption(account.id);
      setTyped("");
      onClose();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame open={open} label={`Turn off encryption for ${account.name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm">
          Every record and file of this account is decrypted on this device and stored{" "}
          <strong>readable on the server</strong> again. Anyone with access to the server can then
          read your tasks, notes and files.
        </p>
        <div>
          <label htmlFor={id} className="field-label">
            Type {account.name} to confirm
          </label>
          <input
            id={id}
            className="text-field"
            autoComplete="off"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            data-autofocus
          />
        </div>
        <Problem text={problem} />
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="danger-button" disabled={!matches || busy}>
            {busy ? "Decrypting..." : "Turn off encryption"}
          </button>
        </div>
      </form>
    </Frame>
  );
}

function ChangeDialog({
  open,
  account,
  onClose,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
}) {
  const sync = useSync();
  const [value, setValue] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const wrong = check(value, again);
    if (wrong || !sync) return setProblem(wrong);
    setBusy(true);
    try {
      await sync.changePassphrase(account.id, value);
      setValue("");
      setAgain("");
      onClose();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame open={open} label="Change encryption passphrase" onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-muted">
          Your other devices stay unlocked. New devices need the new passphrase; the recovery key
          keeps working.
        </p>
        <NewPassphrase
          label="New passphrase"
          value={value}
          again={again}
          onChange={(one, two) => {
            setValue(one);
            setAgain(two);
          }}
        />
        <Problem text={problem} />
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? "Saving..." : "Change passphrase"}
          </button>
        </div>
      </form>
    </Frame>
  );
}

/** Unlocks this device with the passphrase, or with the recovery key and a new passphrase. */
export function UnlockDialog({
  open,
  account,
  onClose,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
}) {
  const sync = useSync();
  const [recovering, setRecovering] = useState(false);
  const [secret, setSecret] = useState("");
  const [value, setValue] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();

  const finish = () => {
    setSecret("");
    setValue("");
    setAgain("");
    setProblem(null);
    setRecovering(false);
    onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync || !secret) return;
    const wrong = recovering ? check(value, again) : null;
    if (wrong) return setProblem(wrong);
    setBusy(true);
    try {
      if (recovering) await sync.recover(account.id, secret, value);
      else await sync.unlock(account.id, secret);
      finish();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame open={open} label={`Unlock ${account.name}`} onClose={finish}>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-muted">
          {recovering
            ? "Enter the recovery key you saved when you turned encryption on, then choose a new passphrase."
            : "This account is end-to-end encrypted. Enter its encryption passphrase (not your sign-in password) to sync on this device."}
        </p>
        <div>
          <label htmlFor={id} className="field-label">
            {recovering ? "Recovery key" : "Encryption passphrase"}
          </label>
          <input
            id={id}
            type={recovering ? "text" : "password"}
            required
            autoComplete={recovering ? "off" : "current-password"}
            spellCheck={false}
            className={`text-field ${recovering ? "font-mono" : ""}`}
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            data-autofocus
          />
        </div>
        {recovering && (
          <NewPassphrase
            label="New passphrase"
            value={value}
            again={again}
            onChange={(one, two) => {
              setValue(one);
              setAgain(two);
            }}
          />
        )}
        <Problem text={problem} />
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <button
            type="button"
            className="text-sm underline"
            onClick={() => {
              setRecovering(!recovering);
              setSecret("");
              setProblem(null);
            }}
          >
            {recovering ? "Use the passphrase" : "Use recovery key"}
          </button>
          <div className="flex gap-2">
            <button type="button" className="secondary-button" onClick={finish}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? "Unlocking..." : "Unlock"}
            </button>
          </div>
        </div>
      </form>
    </Frame>
  );
}
