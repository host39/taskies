import type { Account } from "@taskies/wasm";
import {
  passwordSlot,
  usableKeys,
  type VaultHeader,
  type VaultSlot,
  type VaultSlotKind,
} from "@taskies/wasm/crypto";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { useProof } from "@web/components/Accounts/useProof";
import { useReauth } from "@web/components/Accounts/useReauth";
import { ApproveVault, ReceiveVault } from "@web/components/Accounts/VaultTransfer";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefButton, PrefGroup, PrefItem, PrefSwitch } from "@web/components/Settings/Pref";
import { KeyCode } from "@web/components/Sharing/KeyCheck";
import { useSharing } from "@web/components/Sharing/useSharing";
import { useUi } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { isWindows } from "@web/native";
import { confirmed, latest, passwordKey, setupStatus, stepped, wipe } from "@web/sync/auth";
import {
  type PreparedKey,
  type PreparedRecoveryKey,
  RecoveryKeyConflict,
  STALE_PASSWORD,
} from "@web/sync/engine";
import { useSync, useSyncState } from "@web/sync/hooks";
import { autoUnlock } from "@web/sync/signin";
import { type RestoreReview, readState } from "@web/sync/taskies";
import type { Progress } from "@web/sync/types";
import { keyPath, keySupport, knownSupport, rpId } from "@web/sync/webauthn";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  LuFingerprint,
  LuKeyRound,
  LuLoaderCircle,
  LuLock,
  LuLogIn,
  LuPlus,
  LuQrCode,
  LuRefreshCw,
  LuShieldCheck,
  LuTrash2,
  LuTriangleAlert,
  LuUsers,
} from "react-icons/lu";

/** Matches `kdf::MIN_PASSPHRASE` in `taskies-crypto`, which refuses shorter ones itself. */
const MIN_LENGTH = 12;

type Mode = "close" | "open" | "passphrase" | "setup" | "unlock" | "replace" | "restart";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Asks for the second step that the server wants for an action, and the `dialog` to render. */
function useStepped(account: Account) {
  const sync = useSync();
  const token = sync?.secret(account.id) ?? "";
  const { ask, dialog } = useProof(account.url, token);
  const step = <T,>(action: () => Promise<T>) => {
    const session = sync?.secret(account.id) ?? "";
    return stepped(account.url, session, (again) => ask(again, session), action);
  };
  return { step, dialog };
}

function useVaultAuthorization(account: Account, explanation: string) {
  const sync = useSync();
  const { step, dialog } = useStepped(account);
  const reauth = useReauth(account.url, sync?.secret(account.id) ?? "", false, {
    explanation,
    signInAgain: (onDone, onCancel) => (
      <TaskiesSignIn
        again
        url={account.url}
        intent={{ kind: "again", account: account.id }}
        onCancel={onCancel}
        onToken={async (token, keys) => {
          if (!sync) return;
          try {
            await sync.setSecret(account.id, token, account.url);
            if (keys) await autoUnlock(sync, account.id, keys);
            onDone();
          } finally {
            if (keys) wipe(keys);
          }
        }}
      />
    ),
  });
  return {
    authorize: <T,>(action: () => Promise<T>) => confirmed(reauth.confirm, () => step(action)),
    dialog: (
      <>
        {dialog}
        {reauth.dialog}
      </>
    ),
  };
}

/** What each kind of key vault slot is called. */
const KIND: Record<VaultSlotKind, string> = {
  passphrase: "Passphrase",
  recovery_key: "Recovery Key",
  security_key: "Security Key",
  password: "Sign-In Password",
  server: "This Server",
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

/** Whether the vault has a passphrase slot; before it is read, assume so. */
function hasPassphrase(header: VaultHeader | undefined): boolean {
  return !header || header.slots.some((slot) => slot.kind === "passphrase");
}

/** Whether a recovery key stays without `slot`: only-your-devices accounts always have one. */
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
 * Settings, Accounts: who can open one Taskies account (`docs/e2ee.md`). While the server can,
 * there is nothing else to see or do. When only the person's devices can, it shows whether this
 * device is unlocked, the ways to unlock (slots), a new passphrase or key, and the sharing code.
 * Nothing secret is shown after a recovery key step.
 */
export function Encryption({ account }: { account: Account }) {
  const sync = useSync();
  const offered = useOffered(account.url);
  const { status } = useSyncState();
  const [mode, setMode] = useState<Mode | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [restartKey, setRestartKey] = useState<string>();
  const { run } = useUi();
  const restart = useVaultAuthorization(account, "Confirm your sign-in before starting over.");
  const close = () => setMode(null);
  if (!sync) return null;
  const { access, unlocked, pending } = sync.encryption(account.id);
  const locked = status[account.id]?.status === "locked";
  const personal = access === "end_to_end";
  const header = sync.vault(account.id);
  const state = status[account.id];
  const review = readState(account.state).restoreReview;
  const needsUnlock = locked && !state?.unproven && !state?.encryptionSetup;
  const open = personal && !locked && unlocked;

  return (
    <PrefGroup title="Who Can Open My Data">
      <PrefSwitch
        icon={<LuLock aria-hidden size={24} />}
        title="Enable End-to-End Encryption"
        summary={
          personal
            ? "The server cannot read your tasks, notes or files, and cannot help you get them back."
            : "Off: the server can open your data, so signing in is all you need on a new device."
        }
        checked={personal}
        disabled={locked || !unlocked}
        onChange={(checked) => setMode(checked ? "close" : "open")}
      />
      {personal && !locked && unlocked && state?.sharing && (
        <PrefSwitch
          icon={<LuShieldCheck aria-hidden size={24} />}
          title="Stop Sharing When a Key Changes"
          summary={
            state.sharing.stopsOnChange
              ? "When somebody's key changes, you share nothing more with them until you compare the codes."
              : "When somebody's key changes, you see a notice and sharing goes on."
          }
          checked={state.sharing.stopsOnChange}
          disabled={savingPolicy}
          onChange={(on) =>
            run(async () => {
              setSavingPolicy(true);
              try {
                const groups = await sync.groups(account.id);
                await groups.stopOnChange(on);
                await sync.runAccount(account.id, true);
              } finally {
                setSavingPolicy(false);
              }
            })
          }
        />
      )}
      {state?.unproven && <Unproven account={account} databaseRestored={state.databaseRestored} />}
      {review?.length ? <RestoredMembers account={account} lists={review} /> : null}
      {!locked && pending && <Rewriting progress={state?.progress} />}
      {personal && <Stale account={account} />}
      {state?.encryptionSetup && (
        <PrefButton
          icon={<LuKeyRound aria-hidden size={24} />}
          tone="accent"
          title="Set Up End-to-End Encryption"
          summary="Save a recovery key before this account starts syncing."
          onClick={() => setMode("setup")}
        />
      )}
      {mode === "setup" && <EncryptionSetup account={account} onClose={close} />}
      {needsUnlock && (
        <PrefButton
          icon={<LuKeyRound aria-hidden size={24} />}
          tone="accent"
          title="Unlock"
          aria-label={`Unlock ${account.name}`}
          onClick={() => setMode("unlock")}
        />
      )}
      <DeviceTransfer account={account} header={header} locked={needsUnlock} unlocked={open} />
      {needsUnlock && (
        <PrefButton
          icon={<LuTrash2 aria-hidden size={24} />}
          tone="danger"
          title="Start Over"
          summary="If nothing unlocks this account: delete what the server stores for it."
          disabled={!header}
          onClick={() => {
            setRestartKey(header?.kid);
            setMode("restart");
          }}
        />
      )}
      {open && (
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
      <ReplaceDialog
        open={mode === "replace" || mode === "close"}
        closing={mode === "close"}
        account={account}
        onClose={close}
      />
      <ConfirmDialog
        open={mode === "open"}
        title="Let the Server Open Your Data?"
        confirm="Let It Open"
        onCancel={close}
        onConfirm={() => {
          close();
          void run(() => sync.openToServer(account.id));
        }}
      >
        The server gets a copy of your key, so whoever runs it can read your tasks, notes and files.
        Signing in is then enough on a new device.
      </ConfirmDialog>
      <ConfirmDialog
        open={mode === "restart"}
        title="Delete Everything on the Server and Start Over?"
        confirm="Delete and Start Over"
        onCancel={close}
        onConfirm={() => {
          close();
          if (restartKey)
            void run(() => restart.authorize(() => sync.startOver(account.id, restartKey)));
        }}
      >
        This permanently deletes this account’s encryption vault, lists and sections, tasks, files,
        time entries, labels, filters, saved views, synced settings, server backups and the backup
        schedule. It removes the account from lists it joined, and other people lose access to lists
        it shared. Other devices stop syncing until you confirm the reset there.
      </ConfirmDialog>
      {restart.dialog}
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

function DeviceTransfer({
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

function RestoredMembers({ account, lists }: { account: Account; lists: RestoreReview[] }) {
  const sync = useSync();
  const client = useSharing(account);
  const { run } = useUi();
  const [open, setOpen] = useState(true);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (!open || !client) return;
    let active = true;
    void Promise.allSettled(lists.map(({ list }) => client.members(list))).then((answers) => {
      if (!active) return;
      setNames(
        new Map(
          answers.flatMap((answer) =>
            answer.status === "fulfilled"
              ? answer.value.map(({ id, name }) => [id, name] as const)
              : []
          )
        )
      );
    });
    return () => {
      active = false;
    };
  }, [client, lists, open]);
  return (
    <>
      <PrefButton title="Review Restored Sharing" onClick={() => setOpen(true)} />
      <ConfirmDialog
        open={open}
        title="Review Restored Sharing"
        confirm="Done"
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          if (sync) void run(() => sync.dismissRestoreReview(account.id));
        }}
      >
        <p>
          Review who has access to each list after the restore. The backup can include people you
          removed later.
        </p>
        <ul>
          {lists.map(({ list, name, members }) => (
            <li key={list}>
              <strong>{name}</strong>
              <ul>
                {members.map((id) => (
                  <li key={id}>{names.get(id) ?? id}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </>
  );
}

function SharingCode({ account }: { account: Account }) {
  const sync = useSync();
  const kid = sync?.vault(account.id)?.kid;
  const [code, setCode] = useState<string>();
  // A new encryption key brings a new sharing key.
  useEffect(() => {
    let live = true;
    if (kid) {
      sync?.groups(account.id, true).then(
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

/** How far encrypting the account's records and files again is. */
function Rewriting({ progress }: { progress?: Progress }) {
  const id = useId();
  return (
    <PrefItem
      icon={<LuLoaderCircle aria-hidden size={24} className={progress ? "animate-spin" : ""} />}
      title={<span id={id}>Encrypting your records and files</span>}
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
        ) : (
          "Goes on with the next sync, here or on another unlocked device."
        )
      }
    />
  );
}

/** The key ended by what the server says, without proof: only the person can tell. */
function Unproven({ account, databaseRestored }: { account: Account; databaseRestored?: boolean }) {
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
        title={databaseRestored ? "Confirm Server Restore" : "Encryption Changed Elsewhere?"}
        summary={
          databaseRestored
            ? "This server returned an earlier sync history. Confirm the restore if you expected it."
            : "The server says this account has a new key or was started over. It could be wrong, so nothing syncs until you confirm."
        }
        onClick={() => setOpen(true)}
      />
      <ConfirmDialog
        open={open}
        title={
          databaseRestored
            ? "Was This Server Restored?"
            : "Did You Change This Account on Another Device?"
        }
        confirm={databaseRestored ? "Confirm Restore" : "Yes, I did"}
        onConfirm={confirm}
        onCancel={() => setOpen(false)}
      >
        {databaseRestored
          ? "Confirm only if you know the server was restored from a backup. You will need to unlock your account again before sync resumes."
          : "Confirm it only if you replaced the key or started over yourself. If you did not, do not: the server may be misbehaving. After you confirm, this device follows the server."}
      </ConfirmDialog>
    </>
  );
}

/** Says that the password slot no longer opens with the sign-in password, and what to do. */
function Stale({ account }: { account: Account }) {
  const sync = useSync();
  if (!sync?.passwordStale(account.id)) return null;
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

function EncryptionSetup({ account, onClose }: { account: Account; onClose: () => void }) {
  const sync = useSync();
  const { step, dialog } = useStepped(account);
  const [prepared, setPrepared] = useState<{ recovery: string; confirm(): Promise<void> }>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync || busy || (prepared && !saved)) return;
    setBusy(true);
    setProblem(null);
    try {
      if (prepared) {
        await step(prepared.confirm);
        onClose();
      } else {
        setPrepared(await sync.prepareEncryptionSetup(account.id));
      }
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Frame open label="Set Up End-to-End Encryption" onClose={busy ? () => undefined : onClose}>
        <form className="space-y-3" onSubmit={submit}>
          {prepared ? (
            <>
              <p className="text-sm">
                Keep the recovery key somewhere you can reach from another device.
              </p>
              <RecoveryKey account={account} recovery={prepared.recovery} />
              <Saved checked={saved} onChange={setSaved} />
            </>
          ) : (
            <p className="text-sm">
              This server requires end-to-end encryption for new accounts. Create a recovery key so
              you can unlock this account on another device.
            </p>
          )}
          <Problem text={problem} />
          <div className="sheet-actions pt-1">
            <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={busy || (prepared && !saved)}
            >
              {prepared ? "Save and Sync" : "Make Recovery Key"}
            </button>
          </div>
        </form>
      </Frame>
      {dialog}
    </>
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
        const kind = KIND[slot.kind];
        const name = slot.label || kind;
        return (
          <PrefItem
            key={slot.id}
            icon={<SlotIcon kind={slot.kind} />}
            title={<span className="block truncate">{name}</span>}
            summary={`${kind[0]}${kind.slice(1).toLowerCase()}${hostHint(slot, account)} · ${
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
        title={`Remove ${KIND[removing?.kind ?? "recovery_key"]}?`}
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
  const [prepared, setPrepared] = useState<PreparedRecoveryKey | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const replaceId = useId();

  const reset = () => {
    setReplace(true);
    setPrepared(null);
    setSaved(false);
    setProblem(null);
    onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync || inFlight.current || (prepared && !saved)) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    try {
      if (prepared) {
        await sync.confirmRecoveryKey(account.id, prepared);
        reset();
      } else {
        setPrepared(await sync.prepareRecoveryKey(account.id, replace ? old : []));
      }
    } catch (error) {
      if (error instanceof RecoveryKeyConflict) {
        setPrepared(null);
        setSaved(false);
      }
      setProblem(message(error));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const close = () => {
    if (!inFlight.current) reset();
  };

  return (
    <Frame open={open} label="New Recovery Key" onClose={close}>
      <form onSubmit={submit} className="space-y-3">
        {prepared ? (
          <>
            <p className="text-sm">Print the new recovery key or keep it in a password manager.</p>
            <RecoveryKey account={account} recovery={prepared.recovery} />
            <Saved checked={saved} onChange={setSaved} />
          </>
        ) : (
          <>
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
                  disabled={busy}
                  onChange={(event) => setReplace(event.target.checked)}
                />
              </label>
            )}
          </>
        )}
        <Problem text={problem} />
        <div className="sheet-actions pt-1">
          <button type="button" className="secondary-button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary-button"
            disabled={busy || (prepared !== null && !saved)}
          >
            {busy ? (
              <Working label={prepared ? "Saving Key…" : "Making Key…"} />
            ) : prepared ? (
              "Activate Recovery Key"
            ) : (
              "Make Key"
            )}
          </button>
        </div>
      </form>
    </Frame>
  );
}

/**
 * A new key for the account: a new passphrase, the recovery key to save, then the change and the
 * encryption of everything again, which goes on in the settings page if this is closed. With
 * `closing` it is the switch to "Only my devices can open it", which needs a new key because the
 * server had the old one.
 */
function ReplaceDialog({
  open,
  closing,
  account,
  onClose,
}: {
  open: boolean;
  closing: boolean;
  account: Account;
  onClose: () => void;
}) {
  const sync = useSync();
  const [value, setValue] = useState("");
  const [again, setAgain] = useState("");
  const { authorize, dialog } = useVaultAuthorization(
    account,
    "Confirm your sign-in before replacing this account’s encryption key."
  );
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
        await authorize(() => sync.replaceKey(account.id, made));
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
        label={
          closing
            ? `Only your devices open ${account.name}`
            : `Replace the encryption key of ${account.name}`
        }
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
                {closing ? (
                  <li>
                    If you forget the passphrase and lose the recovery key, nobody can decrypt your
                    data, not even the server's operator.
                  </li>
                ) : (
                  <li>
                    The old passphrase, recovery keys, security keys and password unlock stop
                    working. Add security keys and your password again after.
                  </li>
                )}
                <li>
                  Your sharing code changes. People in lists you joined have to let you in again.
                </li>
                <li>Someone who already had the old key can still read copies made before.</li>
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
                closing ? (
                  "Use New Key"
                ) : (
                  "Replace key"
                )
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
