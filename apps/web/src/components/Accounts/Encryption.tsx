import type { Account } from "@taskies/wasm";
import {
  passwordSlot,
  usableKeys,
  type VaultHeader,
  type VaultSlot,
  type VaultSlotKind,
} from "@taskies/wasm/crypto";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefBlock, PrefButton, PrefGroup, PrefItem } from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { isWindows } from "@web/native";
import { latest, passwordKey, setupStatus } from "@web/sync/auth";
import { type Prepared, STALE_PASSWORD } from "@web/sync/engine";
import { useSync, useSyncState } from "@web/sync/hooks";
import { keyPath, keySupport, knownSupport, rpId } from "@web/sync/webauthn";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import {
  LuFingerprint,
  LuKeyRound,
  LuLoaderCircle,
  LuLock,
  LuLockOpen,
  LuLogIn,
  LuPlus,
  LuShieldCheck,
  LuTrash2,
  LuTriangleAlert,
} from "react-icons/lu";

/** Matches `kdf::MIN_PASSPHRASE` in `taskies-crypto`, which refuses shorter ones itself. */
const MIN_LENGTH = 12;

type Mode = "enable" | "disable" | "passphrase" | "unlock";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What each kind of key vault slot is called. */
const KIND: Record<VaultSlotKind, string> = {
  passphrase: "Passphrase",
  recovery_key: "Recovery key",
  security_key: "Security key",
  password: "Sign-in password",
};

/** Whether this device can add and use security keys; false until the check is done. */
/** Whether the server offers password sign-in, which the password unlock needs (as `Password`). */
function useOffered(url: string): boolean {
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    let live = true;
    setupStatus(url).then(
      (setup) => live && setOffered(setup.methods.includes("password")),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [url]);
  return offered;
}

function useKeySupport(): boolean {
  const [supported, setSupported] = useState(knownSupport);
  useEffect(() => {
    let live = true;
    keySupport().then(
      (value) => live && setSupported(value),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, []);
  return supported;
}

/** The icon of a slot's kind. */
/**
 * A busy button's label with a spinner: stretching a passphrase takes a second or more (2 to 3 on
 * a phone), and runs in a worker, so the page keeps drawing it.
 */
function Working({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-2" role="status">
      <LuLoaderCircle aria-hidden size={16} className="animate-spin" />
      {label}
    </span>
  );
}

function SlotIcon({ kind }: { kind: VaultSlotKind }) {
  if (kind === "passphrase") return <LuKeyRound aria-hidden size={24} />;
  if (kind === "security_key") return <LuFingerprint aria-hidden size={24} />;
  if (kind === "password") return <LuLogIn aria-hidden size={24} />;
  return <LuShieldCheck aria-hidden size={24} />;
}

/** Names the site a security key is bound to when it is not this one, as it cannot unlock here. */
function hostHint(slot: VaultSlot, account: Account): string {
  return slot.rpId && slot.rpId !== rpId(account.url) ? ` for ${slot.rpId}` : "";
}

/** Why this app offers no security keys (`docs/e2ee.md`, "Where Keys Work"). */
const NO_KEYS =
  "This app can't use security keys or passkeys yet. Add and use them in a browser; here, unlock with the passphrase or a recovery key.";

/** Whether the vault has a passphrase slot; an account without a vault always has one. */
function hasPassphrase(header: VaultHeader | undefined): boolean {
  return !header || header.slots.some((slot) => slot.kind === "passphrase");
}

/**
 * Whether removing `slot` leaves a way to unlock: never none, and never the password slot alone,
 * which a password reset would strand (rsauth ADR-016).
 */
function removable(header: VaultHeader, slot: VaultSlot): boolean {
  const rest = header.slots.filter((other) => other.id !== slot.id);
  return rest.some((other) => other.kind !== "password");
}

/** When a slot last unlocked, as a summary. */
function lastUse(slot: VaultSlot): string {
  const date = slot.lastUsedAt ? new Date(slot.lastUsedAt) : undefined;
  if (!date || Number.isNaN(date.getTime())) return "Never used";
  return `Last used ${date.toLocaleDateString()}`;
}

/**
 * Settings, Accounts: end-to-end encryption of one Taskies account (`docs/e2ee.md`). Shows
 * whether it is on and whether this device is unlocked, and turns it on or off, changes the
 * passphrase, unlocks (also with a security key), and lists the key vault's ways to unlock
 * (slots) with a new recovery key, a new security key, and removal. Nothing secret is shown
 * after a recovery key step.
 */
export function Encryption({ account }: { account: Account }) {
  const sync = useSync();
  const offered = useOffered(account.url);
  const { accounts, status } = useSyncState();
  const { run } = useUi();
  const [mode, setMode] = useState<Mode | null>(null);
  if (!sync) return null;
  const { enabled, unlocked } = sync.encryption(account.id);
  const locked = enabled && (!unlocked || status[account.id]?.status === "locked");
  // CalDAV and WebDAV servers hold data in plain text: encryption waits until they are removed.
  const plain = accounts.find((other) => other.kind === "caldav" || other.kind === "webdav");
  const header = sync.vault(account.id);
  const close = () => setMode(null);

  return (
    <PrefGroup title="End-to-End Encryption">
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
          title="Turn On"
          aria-label={`Turn on encryption for ${account.name}`}
          onClick={() => setMode("enable")}
        />
      )}
      <Stale account={account} enabled={enabled} />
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
            title={hasPassphrase(header) ? "Change Passphrase" : "Add Passphrase"}
            onClick={() => setMode("passphrase")}
          />
          {header && <Slots account={account} header={header} offered={offered} />}
          <PrefButton
            icon={<LuLockOpen aria-hidden size={24} />}
            tone="danger"
            title="Turn Off"
            aria-label={`Turn off encryption for ${account.name}`}
            onClick={() => setMode("disable")}
          />
        </>
      )}
      {mode === "enable" && plain && (
        <PrefBlock>
          <p className="text-sm" role="alert">
            {plain.kind === "caldav"
              ? `Remove the CalDAV account ${plain.name} first: CalDAV apps cannot read encrypted data.`
              : `Remove the WebDAV folder ${plain.name} first: it keeps its data unencrypted.`}{" "}
            Its projects stay on this device as local projects.
          </p>
          <div className="pref-actions">
            <button type="button" className="secondary-button" onClick={close}>
              Cancel
            </button>
            <button
              type="button"
              className="danger-button"
              onClick={() => run(() => sync.removeAccount(plain.id, true))}
            >
              Remove {plain.name} and keep its projects
            </button>
          </div>
        </PrefBlock>
      )}
      <EnableDialog open={mode === "enable" && !plain} account={account} onClose={close} />
      <DisableDialog open={mode === "disable"} account={account} onClose={close} />
      <ChangeDialog
        open={mode === "passphrase"}
        account={account}
        adding={!hasPassphrase(header)}
        onClose={close}
      />
      <UnlockDialog open={mode === "unlock"} account={account} onClose={close} />
    </PrefGroup>
  );
}

/** Says that the password slot no longer opens with the sign-in password, and what to do. */
function Stale({ account, enabled }: { account: Account; enabled: boolean }) {
  const sync = useSync();
  if (!enabled || !sync?.passwordStale(account.id)) return null;
  return (
    <PrefItem
      tone="danger"
      icon={<LuTriangleAlert aria-hidden size={24} />}
      title="Your password unlock is out of date"
      summary={STALE_PASSWORD}
    />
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
          Type It Again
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

/** A recovery key shown once, with copy and download. */
function RecoveryKey({ account, recovery }: { account: Account; recovery: string }) {
  const download = () => {
    const text = `Taskies recovery key for ${account.name} (${account.url})\n\n${recovery}\n`;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    link.download = "taskies-recovery-key.txt";
    link.click();
    // Revoked once the browser has started the download; revoking at once can cancel it.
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
    </>
  );
}

/** The "I saved my recovery key" tick that every recovery key step needs. */
function Saved({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-start gap-2 text-sm">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-1"
        data-autofocus
      />
      <label htmlFor={id}>I saved my recovery key somewhere safe.</label>
    </div>
  );
}

/**
 * The key vault's slots (`docs/e2ee.md`, "Vault Client Rules"): each way to unlock with its kind
 * and last use, a new recovery key, a new security key, removing any of them (the passphrase
 * too, but never the last slot), and a warning while only one is left.
 */
export function Slots({
  account,
  header,
  offered,
}: {
  account: Account;
  header: VaultHeader;
  offered: boolean;
}) {
  const sync = useSync();
  const { run } = useUi();
  const keys = useKeySupport();
  const [making, setMaking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<VaultSlot | null>(null);
  const [password, setPassword] = useState(false);
  const stale = sync?.passwordStale(account.id) ?? false;
  const hasPassword = passwordSlot(header) !== undefined;
  // The password slot never counts: a reset strands it, so it may not be the only one left.
  const last = header.slots.filter((slot) => slot.kind !== "password").length <= 1;
  const remove = async () => {
    const slot = removing;
    setRemoving(null);
    if (sync && slot) await run(() => sync.removeSlot(account.id, slot.id));
  };

  return (
    <>
      {header.slots.map((slot) => {
        const name = slot.label || KIND[slot.kind];
        return (
          <PrefItem
            key={slot.id}
            icon={<SlotIcon kind={slot.kind} />}
            title={<span className="block truncate">{name}</span>}
            summary={`${KIND[slot.kind]}${hostHint(slot, account)} · ${
              slot.kind === "password" && stale ? "Out of date: replace it" : lastUse(slot)
            }`}
            end={
              removable(header, slot) && (
                <button
                  type="button"
                  className="pref-icon-button -my-2 -mr-2"
                  aria-label={`Remove ${name}`}
                  title="Remove"
                  onClick={() => setRemoving(slot)}
                >
                  <LuTrash2 aria-hidden size={20} />
                </button>
              )
            }
          />
        );
      })}
      {last && (
        <PrefItem
          tone="danger"
          icon={<LuTriangleAlert aria-hidden size={24} />}
          title="Only one way to unlock"
          summary={
            hasPassword
              ? "Besides your password, which a password reset makes stop working. Lose this one too and nobody can decrypt your data. Make a recovery key."
              : "Lose it and nobody can decrypt your data. Make a recovery key."
          }
        />
      )}
      {offered && (!hasPassword || stale) && (
        <PrefButton
          icon={<LuLogIn aria-hidden size={24} />}
          tone="accent"
          title={stale ? "Replace Password Unlock" : "Unlock with My Password"}
          summary={
            stale
              ? "Your password changed or was reset: make your current password unlock again."
              : "Signing in with your password unlocks too, with no passphrase. Your other ways to unlock stay."
          }
          onClick={() => setPassword(true)}
        />
      )}
      <PrefButton
        icon={<LuPlus aria-hidden size={24} />}
        tone="accent"
        title="Make a New Recovery Key"
        onClick={() => setMaking(true)}
      />
      {keys && (
        <PrefButton
          icon={<LuFingerprint aria-hidden size={24} />}
          tone="accent"
          title="Add Security Key"
          onClick={() => setAdding(true)}
        />
      )}
      {!keys && keyPath() !== "browser" && (
        <PrefItem
          icon={<LuFingerprint aria-hidden size={24} />}
          title="Security Keys"
          summary={NO_KEYS}
        />
      )}
      <KeyDialog open={adding} account={account} onClose={() => setAdding(false)} />
      <PasswordDialog
        open={password}
        account={account}
        replacing={hasPassword}
        onClose={() => setPassword(false)}
      />
      <RecoveryDialog
        open={making}
        account={account}
        header={header}
        onClose={() => setMaking(false)}
      />
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${KIND[removing?.kind ?? "recovery_key"].toLowerCase()}?`}
        confirm="Remove"
        onConfirm={() => void remove()}
        onCancel={() => setRemoving(null)}
      >
        It stops unlocking this account on new devices. Devices that are unlocked stay unlocked.
      </ConfirmDialog>
    </>
  );
}

/**
 * Adds the sign-in password as a way to unlock, or replaces a stale password slot: the password is
 * checked with an OPAQUE sign-in on this device, whose export key wraps the key (`docs/e2ee.md`,
 * "Password Slot"). The extra session it makes is signed out at once.
 */
function PasswordDialog({
  open,
  account,
  replacing,
  onClose,
}: {
  open: boolean;
  account: Account;
  replacing: boolean;
  onClose: () => void;
}) {
  const sync = useSync();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();

  const reset = () => {
    setValue("");
    setProblem(null);
    onClose();
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const token = sync?.secret(account.id);
    if (!sync || !token) return setProblem("Sign in to this account first.");
    setBusy(true);
    try {
      await sync.addPassword(account.id, latest(await passwordKey(account.url, token, value)));
      reset();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  const label = replacing ? "Replace password unlock" : "Unlock with my password";
  return (
    <Frame open={open} label={label} onClose={busy ? () => undefined : reset}>
      <form onSubmit={add} className="space-y-3">
        <p className="text-sm text-muted">
          Signing in to {account.name} with your password then unlocks encryption on new devices
          too. Keep another way to unlock next to it (a passphrase, recovery key, or security key):
          an administrator or a password reset by email gives you a new password that cannot unlock,
          and without another way nobody could decrypt your data.
        </p>
        <p className="text-sm text-muted">
          This unlock is only as strong as your sign-in password: whoever holds the server's
          database and its setup secret can guess the password offline. A long passphrase, a
          security key, or the recovery key is stronger.
        </p>
        <div>
          <label htmlFor={id} className="field-label">
            Sign-in password
          </label>
          <input
            id={id}
            type="password"
            required
            autoComplete="current-password"
            className="text-field"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            data-autofocus
          />
        </div>
        <Problem text={problem} />
        <div className="sheet-actions pt-1">
          <button type="button" className="secondary-button" onClick={reset} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? "Checking..." : replacing ? "Replace" : "Use my password"}
          </button>
        </div>
      </form>
    </Frame>
  );
}

/** Adds a security key or passkey: a label, then the browser's prompts (two touches). */
function KeyDialog({
  open,
  account,
  onClose,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
}) {
  const sync = useSync();
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const id = useId();

  const reset = () => {
    setLabel("");
    setProblem(null);
    onClose();
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync) return;
    setBusy(true);
    try {
      await sync.addKey(account.id, label);
      reset();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame open={open} label="Add Security Key" onClose={busy ? () => undefined : reset}>
      <form onSubmit={add} className="space-y-3">
        <p className="text-sm text-muted">
          A security key or passkey with PIN or fingerprint unlocks this account on this device.
          Touch it twice when asked.
        </p>
        {isWindows() && (
          <p className="text-sm text-muted">
            On Windows this key is tied to your Windows account, not to Taskies: other programs you
            run can ask for it too, with a touch or Windows Hello.
          </p>
        )}
        <div>
          <label htmlFor={id} className="field-label">
            Name
          </label>
          <input
            id={id}
            className="text-field"
            maxLength={64}
            autoComplete="off"
            placeholder="Blue key"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            data-autofocus
          />
        </div>
        <Problem text={problem} />
        <div className="sheet-actions pt-1">
          <button type="button" className="secondary-button" onClick={reset} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? "Touch your key..." : "Add key"}
          </button>
        </div>
      </form>
    </Frame>
  );
}

/** Makes a new recovery key, optionally in place of the old ones, and shows it once. */
function RecoveryDialog({
  open,
  account,
  header,
  onClose,
}: {
  open: boolean;
  account: Account;
  header: VaultHeader;
  onClose: () => void;
}) {
  const sync = useSync();
  const old = header.slots.filter((slot) => slot.kind === "recovery_key").map((slot) => slot.id);
  const [replace, setReplace] = useState(true);
  const [recovery, setRecovery] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const replaceId = useId();

  const reset = () => {
    setReplace(true);
    setRecovery(null);
    setSaved(false);
    setProblem(null);
    onClose();
  };

  const make = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync) return;
    setBusy(true);
    try {
      setRecovery(await sync.newRecoveryKey(account.id, replace ? old : []));
      setProblem(null);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  // Once made, the key is in use: the dialog stays until the user says it is saved.
  const close = recovery && !saved ? () => undefined : reset;

  return (
    <Frame open={open} label="New Recovery Key" onClose={close}>
      {!recovery ? (
        <form onSubmit={make} className="space-y-3">
          <p className="text-sm text-muted">
            A recovery key unlocks this account if you forget the passphrase. It is shown once.
          </p>
          {old.length > 0 && (
            <label htmlFor={replaceId} className="switch-row cursor-pointer">
              Remove the Old Recovery Keys
              <input
                id={replaceId}
                type="checkbox"
                role="switch"
                className="pref-switch small-switch"
                checked={replace}
                aria-checked={replace}
                onChange={(event) => setReplace(event.target.checked)}
              />
            </label>
          )}
          <Problem text={problem} />
          <div className="sheet-actions pt-1">
            <button type="button" className="secondary-button" onClick={reset}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? "Making key..." : "Make key"}
            </button>
          </div>
        </form>
      ) : (
        <div className="space-y-3">
          <p className="text-sm">
            Your new recovery key. Print it, or keep it in a password manager.
          </p>
          <RecoveryKey account={account} recovery={recovery} />
          <Saved checked={saved} onChange={setSaved} />
          <div className="sheet-actions pt-1">
            <button type="button" className="primary-button" disabled={!saved} onClick={reset}>
              Done
            </button>
          </div>
        </div>
      )}
    </Frame>
  );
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
  const [created, setCreated] = useState<Prepared | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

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
            <li>CalDAV accounts cannot be used while encryption is on.</li>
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
          <div className="sheet-actions pt-1">
            <button type="button" className="secondary-button" onClick={reset}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? <Working label="Making keys..." /> : "Continue"}
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={confirm} className="space-y-3">
          <p className="text-sm">
            This is your recovery key. It unlocks your data if you forget the passphrase. It is
            shown only now: print it, or keep it in a password manager.
          </p>
          <RecoveryKey account={account} recovery={created.recovery} />
          <Saved checked={saved} onChange={setSaved} />
          <Problem text={problem} />
          <div className="sheet-actions pt-1">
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
        <div className="sheet-actions pt-1">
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
  adding,
  onClose,
}: {
  open: boolean;
  account: Account;
  /** The vault has no passphrase slot yet, so this adds one. */
  adding: boolean;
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
    <Frame
      open={open}
      label={adding ? "Add encryption passphrase" : "Change encryption passphrase"}
      onClose={onClose}
    >
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-muted">
          Your other devices stay unlocked. New devices can unlock with{" "}
          {adding ? "this" : "the new"} passphrase; your other ways to unlock keep working.
        </p>
        <NewPassphrase
          label="New Passphrase"
          value={value}
          again={again}
          onChange={(one, two) => {
            setValue(one);
            setAgain(two);
          }}
        />
        <Problem text={problem} />
        <div className="sheet-actions pt-1">
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? <Working label="Saving..." /> : adding ? "Add passphrase" : "Change passphrase"}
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
  const supported = useKeySupport();
  const header = sync?.vault(account.id);
  const keys =
    supported && header !== undefined && usableKeys(header, rpId(account.url)).length > 0;
  // The vault has keys that this app cannot reach: say so instead of a button that fails.
  const elsewhere =
    !supported &&
    keyPath() !== "browser" &&
    (header?.slots.some((slot) => slot.kind === "security_key") ?? false);
  const [chosen, setChosen] = useState(false);
  // The sign-in password, where the vault has a password slot that is not out of date.
  const stale = sync?.passwordStale(account.id) ?? false;
  const offersPassword =
    header !== undefined &&
    passwordSlot(header) !== undefined &&
    !stale &&
    (sync?.hasSecret(account.id) ?? false);
  const [signIn, setSignIn] = useState(false);
  const byPassword = signIn && offersPassword;
  // Without a passphrase slot, a security key or the recovery key (which sets a new passphrase).
  const phrase = hasPassphrase(header);
  const recovering = !byPassword && (chosen || !phrase);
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
    setChosen(false);
    setSignIn(false);
    onClose();
  };

  /** Unlocks with the export key of a fresh sign-in with the account's password. */
  const withPassword = async () => {
    const token = sync?.secret(account.id);
    if (!sync || !token) return;
    const keys = await passwordKey(account.url, token, secret);
    const result = keys.next
      ? await sync.rekeyPassword(account.id, keys.exportKey, keys.next)
      : await sync.unlockPassword(account.id, keys.exportKey);
    if (result === "stale") throw new Error(STALE_PASSWORD);
    if (result === "none" && !sync.encryption(account.id).unlocked) {
      throw new Error("Your sign-in password does not unlock this account.");
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync || !secret) return;
    const wrong = recovering ? check(value, again) : null;
    if (wrong) return setProblem(wrong);
    setBusy(true);
    try {
      if (byPassword) await withPassword();
      else if (recovering) await sync.recover(account.id, secret, value);
      else await sync.unlock(account.id, secret);
      finish();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  const touch = async () => {
    if (!sync) return;
    setBusy(true);
    try {
      await sync.unlockKey(account.id);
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
        {keys && (!recovering || !phrase) && (
          <button
            type="button"
            className="pref-button"
            disabled={busy}
            onClick={() => void touch()}
          >
            <LuFingerprint aria-hidden size={24} />
            Use Security Key
          </button>
        )}
        {stale && <p className="text-sm text-overdue">{STALE_PASSWORD}</p>}
        <p className="text-sm text-muted">
          {byPassword
            ? "Enter the password you sign in with. It unlocks encryption without the passphrase."
            : recovering
              ? phrase
                ? "Enter the recovery key you saved when you turned encryption on, then choose a new passphrase."
                : keys
                  ? "Touch a security key, or enter the recovery key and choose a passphrase."
                  : "Enter the recovery key and choose a passphrase."
              : "This account is end-to-end encrypted. Enter its encryption passphrase (not your sign-in password) to sync on this device."}
        </p>
        {elsewhere && <p className="text-sm text-muted">{NO_KEYS}</p>}
        <div>
          <label htmlFor={id} className="field-label">
            {byPassword
              ? "Sign-in password"
              : recovering
                ? "Recovery key"
                : "Encryption passphrase"}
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
            label="New Passphrase"
            value={value}
            again={again}
            onChange={(one, two) => {
              setValue(one);
              setAgain(two);
            }}
          />
        )}
        <Problem text={problem} />
        {offersPassword && (
          <button
            type="button"
            className="text-sm underline"
            onClick={() => {
              setSignIn(!signIn);
              setSecret("");
              setProblem(null);
            }}
          >
            {byPassword ? "Use another way" : "Use my sign-in password"}
          </button>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          {phrase && !byPassword ? (
            <button
              type="button"
              className="text-sm underline"
              onClick={() => {
                setChosen(!chosen);
                setSecret("");
                setProblem(null);
              }}
            >
              {recovering ? "Use the passphrase" : "Use recovery key"}
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button type="button" className="secondary-button" onClick={finish}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? <Working label="Unlocking..." /> : "Unlock"}
            </button>
          </div>
        </div>
      </form>
    </Frame>
  );
}
