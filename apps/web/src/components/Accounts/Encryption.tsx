import type { Account } from "@taskies/wasm";
import {
  passwordSlot,
  usableKeys,
  type VaultHeader,
  type VaultSlot,
  type VaultSlotKind,
} from "@taskies/wasm/crypto";
import { useProof } from "@web/components/Accounts/useProof";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefButton, PrefGroup, PrefItem, PrefSwitch } from "@web/components/Settings/Pref";
import { KeyCode } from "@web/components/Sharing/KeyCheck";
import { useUi } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { isWindows } from "@web/native";
import { latest, passwordKey, setupStatus, stepped } from "@web/sync/auth";
import { ServerBackups } from "@web/sync/backups";
import { type Prepared, type PreparedKey, STALE_PASSWORD } from "@web/sync/engine";
import { useSync, useSyncState } from "@web/sync/hooks";
import type { Progress } from "@web/sync/types";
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
  LuRefreshCw,
  LuShieldCheck,
  LuSmartphone,
  LuTrash2,
  LuTriangleAlert,
  LuUsers,
} from "react-icons/lu";

/** Matches `kdf::MIN_PASSPHRASE` in `taskies-crypto`, which refuses shorter ones itself. */
const MIN_LENGTH = 12;

type Mode = "enable" | "disable" | "passphrase" | "unlock" | "replace";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Asks for the second step that the server wants for an action, and the `dialog` to render. */
function useStepped(account: Account) {
  const token = useSync()?.secret(account.id) ?? "";
  const { ask, dialog } = useProof(account.url, token);
  const step = <T,>(action: () => Promise<T>) => stepped(account.url, token, ask, action);
  return { step, dialog };
}

/** What each kind of key vault slot is called. */
const KIND: Record<VaultSlotKind, string> = {
  passphrase: "Passphrase",
  recovery_key: "Recovery key",
  security_key: "Security key",
  password: "Sign-in password",
};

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

/** Whether this device can add and use security keys; false until the check is done. */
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

/** The icon of a slot's kind. */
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

/** Whether a recovery key stays without `slot`: an encrypted account always has one. */
function removable(header: VaultHeader, slot: VaultSlot): boolean {
  return header.slots.some((other) => other.id !== slot.id && other.kind === "recovery_key");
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
export function Encryption({
  account,
  onBackupsChanged,
}: {
  account: Account;
  onBackupsChanged: () => void;
}) {
  const sync = useSync();
  const offered = useOffered(account.url);
  const { accounts, status } = useSyncState();
  const { run } = useUi();
  const [mode, setMode] = useState<Mode | null>(null);
  if (!sync) return null;
  const { enabled, unlocked, kept, optional, leaving, pending } = sync.encryption(account.id);
  const locked = enabled && (!unlocked || status[account.id]?.status === "locked");
  // Encryption waits until plaintext sync accounts are removed.
  const plain = accounts.find(
    (other) => other.kind === "caldav" || other.kind === "webdav" || other.kind === "davx"
  );
  const header = sync.vault(account.id);
  const state = status[account.id];
  const close = () => setMode(null);

  return (
    <PrefGroup title="End-to-End Encryption">
      <PrefSwitch
        icon={enabled ? <LuLock aria-hidden size={24} /> : <LuLockOpen aria-hidden size={24} />}
        title={
          !enabled ? "Off" : locked ? "On, locked on this device" : leaving ? "Turning off" : "On"
        }
        checked={enabled && !leaving}
        disabled={locked}
        onChange={(checked) => {
          if (leaving) void run(() => sync.keepEncryption(account.id));
          else setMode(checked ? "enable" : "disable");
        }}
      />
      {state?.unproven && <Unproven account={account} />}
      {enabled && !locked && (pending || leaving) && (
        <Rewriting leaving={leaving} progress={state?.progress} />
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
      {enabled && !locked && optional && (
        <PrefSwitch
          icon={<LuSmartphone aria-hidden size={24} />}
          title="Stay Unlocked in This Browser"
          summary="Keeps the key in this browser's storage. Without it, you unlock after every reload."
          checked={kept}
          onChange={(checked) => run(() => sync.rememberKey(account.id, checked))}
        />
      )}
      {enabled && !locked && !optional && !kept && (
        <PrefItem
          icon={<LuTriangleAlert aria-hidden size={24} />}
          title="Unlock at every start"
          summary="This device has no secret store that is open, so the app does not keep the key."
        />
      )}
      {enabled && !locked && !leaving && (
        <>
          <PrefButton
            icon={<LuKeyRound aria-hidden size={24} />}
            title={hasPassphrase(header) ? "Change Passphrase" : "Add Passphrase"}
            onClick={() => setMode("passphrase")}
          />
          {header && <Slots account={account} header={header} offered={offered} />}
          <PrefButton
            icon={<LuRefreshCw aria-hidden size={24} />}
            title="Replace Encryption Key"
            summary="After a device was lost or stolen, or someone may have seen a passphrase or recovery key."
            onClick={() => setMode("replace")}
          />
          <SharingCode account={account} />
        </>
      )}
      {plain && (
        <Frame open={mode === "enable"} label="Turn on encryption" onClose={close}>
          <p className="text-sm" role="alert">
            Remove the plaintext sync account {plain.name} first. Its projects stay on this device
            as local projects.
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
        </Frame>
      )}
      <EnableDialog
        open={mode === "enable" && !plain}
        account={account}
        onClose={close}
        onBackupsChanged={onBackupsChanged}
      />
      <DisableDialog open={mode === "disable"} account={account} onClose={close} />
      <ChangeDialog
        open={mode === "passphrase"}
        account={account}
        adding={!hasPassphrase(header)}
        onClose={close}
      />
      <ReplaceDialog open={mode === "replace"} account={account} onClose={close} />
      <UnlockDialog open={mode === "unlock"} account={account} onClose={close} />
    </PrefGroup>
  );
}

/** The code people compare before they share a list with this account. */
function SharingCode({ account }: { account: Account }) {
  const sync = useSync();
  const kid = sync?.vault(account.id)?.kid;
  const [code, setCode] = useState<string>();
  // A new encryption key brings a new sharing key.
  useEffect(() => {
    let live = true;
    if (kid) {
      sync?.groups(account.id).then(
        (groups) => live && setCode(groups.code),
        () => undefined
      );
    }
    return () => {
      live = false;
    };
  }, [sync, account.id, kid]);
  if (!code) return null;
  return (
    <PrefItem
      icon={<LuUsers aria-hidden size={24} />}
      title="Your Sharing Code"
      summary={
        <>
          Read it out to someone who shares a list with you, so they know the key is yours.
          <KeyCode code={code} />
        </>
      }
    />
  );
}

/** How far encrypting or decrypting the account's records and files is. */
function Rewriting({ leaving, progress }: { leaving: boolean; progress?: Progress }) {
  const id = useId();
  const label = leaving ? "Decrypting your records and files" : "Encrypting your records and files";
  return (
    <PrefItem
      icon={<LuLoaderCircle aria-hidden size={24} className={progress ? "animate-spin" : ""} />}
      title={<span id={id}>{label}</span>}
      summary={
        progress ? (
          <>
            {progress.done} of {progress.total}
            <progress
              aria-labelledby={id}
              className="mt-1 block w-full"
              value={progress.done}
              max={Math.max(progress.total, 1)}
            />
          </>
        ) : leaving ? (
          "Goes on with the next sync of this device. Switch encryption on to stop."
        ) : (
          "Goes on with the next sync, here or on another unlocked device."
        )
      }
    />
  );
}

/** The key ended by what the server says, without proof: only the person can tell. */
function Unproven({ account }: { account: Account }) {
  const sync = useSync();
  const { run } = useUi();
  const [open, setOpen] = useState(false);
  if (!sync) return null;
  const confirm = () => {
    setOpen(false);
    void run(() => sync.confirmEnded(account.id));
  };
  return (
    <>
      <PrefButton
        tone="danger"
        icon={<LuTriangleAlert aria-hidden size={24} />}
        title="Encryption Changed Elsewhere?"
        summary="The server says encryption was turned off or has a new key. It could be wrong, so nothing syncs until you confirm."
        onClick={() => setOpen(true)}
      />
      <ConfirmDialog
        open={open}
        title="Did you change encryption on another device?"
        confirm="Yes, I did"
        onConfirm={confirm}
        onCancel={() => setOpen(false)}
      >
        If you turned encryption off, or off and on again, confirm it. If you did not, do not: the
        server may be trying to get your data unencrypted. After you confirm, this device follows
        the server: without encryption, your data is stored readable there.
      </ConfirmDialog>
    </>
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
  return text ? <StatusNotice tone="error">{text}</StatusNotice> : null;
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
 * and last use, a new recovery key, a new security key, and removing any of them but the last
 * recovery key.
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
  onBackupsChanged,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
  onBackupsChanged: () => void;
}) {
  const sync = useSync();
  const { notify } = useUi();
  const [clean, setClean] = useState(false);
  const [value, setValue] = useState("");
  const [again, setAgain] = useState("");
  const { step, dialog } = useStepped(account);
  const [created, setCreated] = useState<Prepared | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const reset = () => {
    setValue("");
    setAgain("");
    setCreated(null);
    setSaved(false);
    setClean(false);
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

  const cleanup = async () => {
    if (!sync) return;
    try {
      const token = sync.secret(account.id);
      const encryption = sync.encryption(account.id);
      if (
        !token ||
        !encryption.enabled ||
        encryption.pending ||
        encryption.leaving ||
        sync.getState().status[account.id]?.status !== "synced"
      ) {
        throw new Error("Sync incomplete");
      }
      const backups = new ServerBackups(account.url, token);
      const overview = await backups.overview();
      if (overview.backups.some((backup) => !backup.encrypted)) {
        await backups.deleteReadable();
      }
    } catch {
      notify({
        text: "Encryption is on. Older backups may remain readable. Finish syncing and retry in Server Backups.",
      });
    } finally {
      // A retry can follow a partial deletion. Refresh even if the response was lost.
      onBackupsChanged();
    }
  };

  const confirm = async (event: FormEvent) => {
    event.preventDefault();
    if (!created || !saved || !sync) return;
    setBusy(true);
    try {
      await step(() => sync.enableEncryption(account.id, created));
      if (clean) await cleanup();
      reset();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Frame open={open} label={`Turn on encryption for ${account.name}`} onClose={reset}>
        {!created ? (
          <form onSubmit={prepare} className="space-y-3">
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
              <li>
                Your devices encrypt every record and file before sending them. The server sees only
                ids, dates of changes and sizes.
              </li>
              <li>
                AI apps connected through a Taskies MCP server ask you to sign in again, and that
                server can read your tasks while they are connected.
              </li>
              <li>
                Older server backups remain readable to the server operator unless you delete them.
              </li>
              <li>CalDAV, WebDAV and DAVx⁵ accounts are unavailable while encryption is on.</li>
              <li>
                Lists you share now stop being shared, and you leave the ones others share with you.
                You can share again with people whose accounts are encrypted too.
              </li>
              <li>
                If you forget the passphrase and lose the recovery key, nobody can decrypt your
                data, not even the server's operator.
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
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={clean}
                disabled={busy}
                onChange={(event) => setClean(event.target.checked)}
              />
              <span>
                Delete Older Server Backups (Recommended)
                <span className="block text-muted">
                  Permanently delete this account’s server backups made without end-to-end
                  encryption after sync finishes. You cannot undo this.
                </span>
              </span>
            </label>
            <Problem text={problem} />
            <div className="sheet-actions pt-1">
              <button type="button" className="secondary-button" onClick={reset}>
                Cancel
              </button>
              <button type="submit" className="primary-button" disabled={!saved || busy}>
                {busy ? <Working label="Encrypting..." /> : "Turn On Encryption"}
              </button>
            </div>
          </form>
        )}
      </Frame>
      {dialog}
    </>
  );
}

/**
 * Replaces the account's key: a new passphrase, the new recovery key to save, then the change and
 * the encryption of everything again, which goes on in the settings page if this is closed.
 */
function ReplaceDialog({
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
  const { step, dialog } = useStepped(account);
  const [made, setMade] = useState<PreparedKey | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const reset = () => {
    setValue("");
    setAgain("");
    setMade(null);
    setSaved(false);
    setProblem(null);
    onClose();
  };

  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
      setProblem(null);
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync) return;
    if (made) {
      if (!saved) return;
      return attempt(async () => {
        await step(() => sync.replaceKey(account.id, made));
        reset();
      });
    }
    const wrong = check(value, again);
    if (wrong) return setProblem(wrong);
    return attempt(async () => setMade(await sync.prepareKey(account.id, value)));
  };

  return (
    <>
      <Frame
        open={open}
        label={`Replace the encryption key of ${account.name}`}
        onClose={busy ? () => undefined : reset}
      >
        <form onSubmit={submit} className="space-y-3">
          {!made ? (
            <>
              <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
                <li>
                  Every record and file is encrypted again with a new key. You can close the app: it
                  goes on later, here or on another device.
                </li>
                <li>Your other devices lock until you enter the new passphrase there.</li>
                <li>
                  The old passphrase, recovery keys, security keys and password unlock stop working.
                  Add security keys and your password again after.
                </li>
                <li>
                  Your sharing code changes too. People in lists you joined have to let you in
                  again.
                </li>
                <li>Someone who already had the old key can still read copies made before.</li>
                <li>
                  If a device was stolen, compare the codes of the people you share with again
                  after.
                </li>
              </ul>
              <NewPassphrase
                label="New Passphrase"
                value={value}
                again={again}
                onChange={(one, two) => {
                  setValue(one);
                  setAgain(two);
                }}
              />
            </>
          ) : (
            <>
              <p className="text-sm">
                This is your new recovery key. It is shown only now: print it, or keep it in a
                password manager.
              </p>
              <RecoveryKey account={account} recovery={made.recovery} />
              <Saved checked={saved} onChange={setSaved} />
            </>
          )}
          <Problem text={problem} />
          <div className="sheet-actions pt-1">
            <button type="button" className="secondary-button" onClick={reset} disabled={busy}>
              Cancel
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={busy || (made !== null && !saved)}
            >
              {busy ? (
                <Working label={made ? "Encrypting..." : "Making keys..."} />
              ) : made ? (
                "Replace key"
              ) : (
                "Continue"
              )}
            </button>
          </div>
        </form>
      </Frame>
      {dialog}
    </>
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
          read your tasks, notes and files. Shared lists stop being shared.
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
            {busy ? <Working label="Decrypting..." /> : "Turn off encryption"}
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
