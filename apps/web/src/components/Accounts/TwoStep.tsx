import type { Account } from "@taskies/wasm";
import { FactorTokens } from "@web/components/Accounts/FactorTokens";
import { describe, Failure } from "@web/components/Accounts/Field";
import { AuthenticatorLink } from "@web/components/Accounts/QrCode";
import { CodeForm, grouped } from "@web/components/Accounts/SecondStep";
import { useReauth } from "@web/components/Accounts/useReauth";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import {
  PrefBlock,
  PrefButton,
  PrefGroup,
  PrefItem,
  PrefSwitch,
} from "@web/components/Settings/Pref";
import {
  type AccessTokenChoice,
  type Ask,
  AuthError,
  addKey,
  addPasskey,
  beginTotp,
  confirmed,
  failed,
  finishTotp,
  keyCreation,
  listKeys,
  type MfaStatus,
  mfaStatus,
  newCodes,
  offersPasskeys,
  type Passkey,
  type Proof,
  passkeyCreation,
  proven,
  removeKey,
  removeTotp,
  setupStatus,
  stepped,
  stepUpOptions,
  type TotpSetup,
} from "@web/sync/auth";
import { useSync } from "@web/sync/hooks";
import { registerKey, signInKey, supportsSignInKeys } from "@web/sync/webauthn";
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
  LuListOrdered,
  LuPlus,
  LuSmartphone,
  LuTrash2,
  LuTriangleAlert,
} from "react-icons/lu";

/**
 * What the server says about the account: its factors, its keys (`null`: none offered), and
 * whether a key can also sign in on its own (`passkey` in the server's methods).
 */
export type Loaded = {
  status: MfaStatus;
  keys: Passkey[] | null;
  passkeys?: boolean;
  accessTokenChoice?: boolean;
};

type Mode =
  | { kind: "app"; setup: TotpSetup }
  | { kind: "key" }
  | { kind: "off" }
  | { kind: "removeApp" }
  | { kind: "removeKey"; key: Passkey }
  | { kind: "codes"; codes: string[] };

/** A factor prompt waiting for the person. */
type Asking = {
  again: boolean;
  resolve: (proof: Proof) => void;
  reject: (error: Error) => void;
};

function cancelled(): Error {
  const error = new Error("Cancelled.");
  error.name = "Cancelled";
  return error;
}

/** A failure as the section shows it. */
function explain(error: unknown): string {
  if (failed(error, "MFA_LOCKED") && error instanceof AuthError && error.wait) {
    const minutes = Math.max(1, Math.ceil(error.wait / 60));
    return `Too many wrong codes. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
  }
  if (failed(error, "LAST_FACTOR")) {
    return "Your role requires two-step sign-in, so the last way to confirm cannot be removed.";
  }
  if (failed(error, "LAST_SIGN_IN")) {
    return "Set up another way to sign in before removing this passkey.";
  }
  return describe(error);
}

function day(value: string | undefined): string | undefined {
  const date = value ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString() : undefined;
}

/**
 * Settings, Accounts: two-step sign-in of one Taskies account (rsauth two-factor
 * authentication, `docs/sync.md`). Shows whether it is on; adds an authenticator app (with its
 * QR code drawn on this device) and security keys or passkeys where the server offers them and
 * this browser has WebAuthn; removes them; makes new recovery codes, shown once; and turns it
 * off. Changes ask for a code or a key, and step the session up first where the server needs it.
 */
export function TwoStep({
  account,
  initial,
  keys,
}: {
  account: Account;
  /** The server's answer when already known (tests); fetched otherwise. */
  initial?: Loaded;
  /** Whether this device can use security keys; checked when left out (tests). */
  keys?: boolean;
}) {
  const sync = useSync();
  const token = sync?.secret(account.id);
  const [loaded, setLoaded] = useState<Loaded | null>(initial ?? null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [selection, setSelection] = useState<{ mode: Mode; choice: AccessTokenChoice }>();
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const url = account.url;
  const device = supportsSignInKeys(url, keys);
  const reauth = useReauth(url, token ?? "");

  const reload = useCallback(async () => {
    if (!token) return;
    const [status, list, setup] = await Promise.all([
      mfaStatus(url, token),
      listKeys(url, token),
      setupStatus(url),
    ]);
    setLoaded(
      status
        ? {
            status,
            keys: list,
            passkeys: offersPasskeys(setup),
            accessTokenChoice: setup.accessTokenChoice,
          }
        : null
    );
  }, [url, token]);

  useEffect(() => {
    if (initial) return;
    // Offline or signed out: the section stays hidden until the next visit.
    reload().catch(() => undefined);
  }, [initial, reload]);

  // Leaving the page cancels an open prompt, so the change it holds ends.
  const open = useRef<Asking | null>(null);
  open.current = asking;
  useEffect(() => () => open.current?.reject(cancelled()), []);

  if (!token || !loaded) return null;
  const { status, totp, saved, on, addable, usesKey } = facts(loaded, device);
  const removing = mode?.kind === "removeKey" ? mode.key : undefined;
  const asksTokens = loaded.accessTokenChoice === true;
  const tokens = asksTokens && selection?.mode === mode ? selection.choice : undefined;
  const needsTokens = asksTokens && tokens === undefined;
  const tokenPolicy = (
    <FactorTokens
      asks={asksTokens}
      choice={tokens}
      onChoice={(choice) => {
        if (mode) setSelection({ mode, choice });
      }}
    />
  );

  // A newer prompt cancels one still open, so no change waits forever.
  const ask: Ask = (again) =>
    new Promise<Proof>((resolve, reject) =>
      setAsking((open) => {
        open?.reject(cancelled());
        return { again, resolve, reject };
      })
    );

  /** Starts a new factor, which the server lets a person add only after they confirmed. */
  const adding = <T,>(start: () => Promise<T>) =>
    confirmed(reauth.confirm, () => stepped(url, token, ask, start));

  /** Runs one change; a cancelled prompt is no failure. The state is read again after. */
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (caught) {
      if (!(caught instanceof Error && caught.name === "Cancelled")) setProblem(explain(caught));
    } finally {
      setBusy(false);
      await reload().catch(() => undefined);
    }
  };

  const startApp = () =>
    act(async () => {
      const setup = await adding(() => beginTotp(url, token));
      setMode({ kind: "app", setup });
    });

  const codes = () =>
    act(async () => {
      const made = await proven(url, token, ask, (proof) => newCodes(url, token, proof));
      setMode({ kind: "codes", codes: made });
    });

  const turnOff = () =>
    act(async () => {
      setMode(null);
      // Keys first: the authenticator, while it stays, answers their removal.
      for (const key of saved) {
        await proven(url, token, ask, (proof) =>
          removeKey(url, token, key.id, proof, undefined, tokens)
        );
        // The next prompt offers a key only while one is left.
        await reload();
      }
      if (totp)
        await proven(url, token, ask, (proof) => removeTotp(url, token, proof, undefined, tokens));
    });

  const close = () => setMode(null);

  return (
    <PrefGroup title="Two-Step Sign-In">
      <PrefSwitch
        icon={<LuKeyRound aria-hidden size={24} />}
        title="Two-Step Sign-In"
        summary={headline(on, status.required)}
        checked={on}
        disabled={busy || (on && status.required)}
        onChange={(next) => (next ? void startApp() : setMode({ kind: "off" }))}
      />
      <Rows
        status={status}
        keys={saved}
        totp={totp}
        on={on}
        addable={addable}
        busy={busy}
        onAddApp={() => void startApp()}
        onRemoveApp={() => setMode({ kind: "removeApp" })}
        onAddKey={() => setMode({ kind: "key" })}
        onRemoveKey={(key) => setMode({ kind: "removeKey", key })}
        onCodes={() => void codes()}
      />
      {problem && (
        <PrefBlock>
          <Failure error={{ message: problem }} />
        </PrefBlock>
      )}
      {mode?.kind === "app" && (
        <AppDialog
          open
          setup={mode.setup}
          tokenPolicy={tokenPolicy}
          confirmDisabled={needsTokens}
          onClose={close}
          onCode={async (code) => {
            await finishTotp(url, token, code, undefined, tokens);
            close();
            await reload().catch(() => undefined);
          }}
        />
      )}
      <KeyDialog
        open={mode?.kind === "key"}
        passkeys={loaded.passkeys === true}
        tokenPolicy={tokenPolicy}
        confirmDisabled={needsTokens}
        onClose={close}
        onAdd={async (label, signIn) => {
          if (signIn) {
            const options = await adding(() => passkeyCreation(url, token));
            await addPasskey(url, token, await registerKey(options), label, undefined, tokens);
          } else {
            const options = await adding(() => keyCreation(url, token));
            await addKey(url, token, await registerKey(options), label, undefined, tokens);
          }
          close();
          await reload().catch(() => undefined);
        }}
      />
      <ConfirmDialog
        open={mode?.kind === "off"}
        title="Turn Off Two-Step Sign-In?"
        confirm="Turn off"
        confirmDisabled={needsTokens}
        onCancel={close}
        onConfirm={() => void turnOff()}
      >
        <p>
          Confirm each removal with a code or key. Other devices signed in to this account have to
          sign in again.
        </p>
        {tokenPolicy}
      </ConfirmDialog>
      <ConfirmDialog
        open={mode?.kind === "removeApp"}
        title="Remove the Authenticator App?"
        confirm="Remove"
        confirmDisabled={needsTokens}
        onCancel={close}
        onConfirm={() =>
          void act(async () => {
            close();
            await proven(url, token, ask, (proof) =>
              removeTotp(url, token, proof, undefined, tokens)
            );
          })
        }
      >
        <p>
          {saved.length > 0
            ? "Your security keys still work."
            : "Two-step sign-in turns off and the recovery codes stop working."}{" "}
          Other devices signed in to this account have to sign in again.
        </p>
        {tokenPolicy}
      </ConfirmDialog>
      <ConfirmDialog
        open={removing !== undefined}
        title={`Remove ${removing?.label ?? "Key"}?`}
        confirm="Remove"
        confirmDisabled={needsTokens}
        onCancel={close}
        onConfirm={() => {
          const id = removing?.id ?? "";
          void act(async () => {
            close();
            await proven(url, token, ask, (proof) =>
              removeKey(url, token, id, proof, undefined, tokens)
            );
          });
        }}
      >
        <p>
          It can no longer confirm sign-in. Other devices signed in to this account have to sign in
          again.
        </p>
        {tokenPolicy}
      </ConfirmDialog>
      {mode?.kind === "codes" && (
        <CodesDialog open account={account} codes={mode.codes} onClose={close} />
      )}
      {reauth.dialog}
      {asking && (
        <ProofDialog
          open
          again={asking.again}
          code={totp || status.recoveryCodes > 0}
          recovery={status.recoveryCodes > 0}
          onKey={
            usesKey
              ? async () => ({ credential: await signInKey(await stepUpOptions(url, token)) })
              : undefined
          }
          onProof={(proof) => {
            setAsking(null);
            asking.resolve(proof);
          }}
          onCancel={() => {
            setAsking(null);
            asking.reject(cancelled());
          }}
        />
      )}
    </PrefGroup>
  );
}

/** What the rows show: the factors, whether it is on, and which key actions this device has. */
function facts(loaded: Loaded, device: boolean) {
  const { status } = loaded;
  const totp = status.factors.includes("totp");
  const saved = loaded.keys ?? [];
  const webauthn = status.factors.includes("webauthn");
  return {
    status,
    totp,
    saved,
    on: totp || webauthn || saved.length > 0,
    // Keys are offered where the server lists them and this device can make them.
    addable: loaded.keys !== null && device,
    usesKey: device && webauthn,
  };
}

/** The switch's summary line. */
function headline(on: boolean, required: boolean): string {
  if (!on) return "Off. Add an app or a key to protect sign-in.";
  return required ? "On. Required for your account." : "On. A code or key after your password.";
}

/** The authenticator app, each key, adding a key, and the recovery codes. */
function Rows({
  status,
  keys,
  totp,
  on,
  addable,
  busy,
  onAddApp,
  onRemoveApp,
  onAddKey,
  onRemoveKey,
  onCodes,
}: {
  status: MfaStatus;
  keys: Passkey[];
  totp: boolean;
  on: boolean;
  addable: boolean;
  busy: boolean;
  onAddApp: () => void;
  onRemoveApp: () => void;
  onAddKey: () => void;
  onRemoveKey: (key: Passkey) => void;
  onCodes: () => void;
}) {
  return (
    <>
      {totp ? (
        <PrefItem
          icon={<LuSmartphone aria-hidden size={24} />}
          title="Authenticator App"
          summary="Set up"
          end={
            <button
              type="button"
              className="pref-icon-button -my-2 -mr-2"
              aria-label="Remove Authenticator App"
              title="Remove"
              disabled={busy}
              onClick={onRemoveApp}
            >
              <LuTrash2 aria-hidden size={20} />
            </button>
          }
        />
      ) : (
        on && (
          <PrefButton
            icon={<LuSmartphone aria-hidden size={24} />}
            tone="accent"
            title="Add Authenticator App"
            disabled={busy}
            onClick={onAddApp}
          />
        )
      )}
      {keys.map((key) => (
        <PrefItem
          key={key.id}
          icon={<LuFingerprint aria-hidden size={24} />}
          title={key.label}
          summary={[
            key.signIn && "Signs in on its own",
            day(key.createdAt) && `Added ${day(key.createdAt)}`,
            day(key.lastUsedAt) ? `Last used ${day(key.lastUsedAt)}` : "Never used",
          ]
            .filter(Boolean)
            .join(" · ")}
          end={
            <button
              type="button"
              className="pref-icon-button -my-2 -mr-2"
              aria-label={`Remove ${key.label}`}
              title="Remove"
              disabled={busy}
              onClick={() => onRemoveKey(key)}
            >
              <LuTrash2 aria-hidden size={20} />
            </button>
          }
        />
      ))}
      {addable && (
        <PrefButton
          icon={<LuPlus aria-hidden size={24} />}
          tone="accent"
          title="Add Security Key"
          summary="Or a passkey on this device"
          disabled={busy}
          onClick={onAddKey}
        />
      )}
      {on && <Codes left={status.recoveryCodes} busy={busy} onClick={onCodes} />}
    </>
  );
}

/** "New recovery codes", flagged while none are saved. */
function Codes({ left, busy, onClick }: { left: number; busy: boolean; onClick: () => void }) {
  const none = left === 0;
  return (
    <PrefButton
      icon={
        none ? <LuTriangleAlert aria-hidden size={24} /> : <LuListOrdered aria-hidden size={24} />
      }
      tone={none ? "accent" : undefined}
      title="New Recovery Codes"
      summary={none ? "None saved. Make them in case you lose your phone or key." : `${left} left`}
      disabled={busy}
      onClick={onClick}
    />
  );
}

/** A dialog with a heading. */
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
      className="md:w-[min(28rem,calc(100vw-2rem))]"
    >
      <div className="space-y-3 p-5">
        <h2 className="text-base font-bold">{label}</h2>
        {children}
      </div>
    </Dialog>
  );
}

/** Runs a dialog's action with a busy flag and its failure inline. */
function useAttempt() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string } | null>(null);
  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      if (!(caught instanceof Error && caught.name === "Cancelled")) {
        setError({ message: explain(caught) });
      }
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, attempt };
}

/** Asks for a code, a recovery code, or a security key to confirm a change. */
export function ProofDialog({
  open,
  again,
  code,
  recovery,
  onKey,
  onProof,
  onCancel,
}: {
  open: boolean;
  /** The second factor after a step-up: the code just used works only once. */
  again: boolean;
  /** Whether a code can answer (an authenticator app or recovery codes). */
  code: boolean;
  recovery: boolean;
  /** Asks the security key, where one can answer here. */
  onKey?: () => Promise<Proof>;
  onProof: (proof: Proof) => void;
  onCancel: () => void;
}) {
  const [useRecovery, setUseRecovery] = useState(false);
  const { busy, error, attempt } = useAttempt();
  return (
    <Frame open={open} label={again ? "Confirm once more" : "Confirm it's you"} onClose={onCancel}>
      <p className="text-sm text-muted">
        {again
          ? "Confirmed. Now confirm the change itself: the next code once the app shows it, another recovery code, or your key again."
          : useRecovery
            ? "Enter one of your recovery codes. It is used up."
            : "Enter the code from your authenticator app, or use your security key."}
      </p>
      {code && (
        <CodeForm
          key={useRecovery ? "recovery" : "totp"}
          recovery={useRecovery}
          confirm
          label="Confirm with a Code"
          cancel="Cancel"
          error={error}
          blocked={busy}
          onCode={async (value) => onProof({ code: value })}
          onCancel={onCancel}
        />
      )}
      {!code && <Failure error={error} />}
      {!code && !onKey && (
        <p className="text-sm">
          Only a security key can confirm this, and this app cannot use one. Make the change in a
          browser.
        </p>
      )}
      {onKey && (
        <button
          type="button"
          className={code ? "secondary-button w-full" : "primary-button w-full"}
          disabled={busy}
          onClick={() => void attempt(async () => onProof(await onKey()))}
        >
          Use a Security Key
        </button>
      )}
      {recovery && !useRecovery && code && (
        <button
          type="button"
          className="pref-text-button justify-center"
          onClick={() => setUseRecovery(true)}
        >
          Use a Recovery Code
        </button>
      )}
      {!code && (
        <div className="pref-actions">
          <button type="button" className="secondary-button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      )}
    </Frame>
  );
}

/** Adds an authenticator app: scan the code or type the key, then confirm with a code. */
export function AppDialog({
  open,
  setup,
  rows,
  tokenPolicy,
  confirmDisabled,
  onCode,
  onClose,
}: {
  open: boolean;
  setup: TotpSetup;
  /** The QR code's modules when already drawn (tests). */
  rows?: boolean[][];
  tokenPolicy?: ReactNode;
  confirmDisabled?: boolean;
  onCode: (code: string) => Promise<void>;
  onClose: () => void;
}) {
  const { busy, error, attempt } = useAttempt();
  return (
    <Frame open={open} label="Add Authenticator App" onClose={busy ? () => undefined : onClose}>
      <p className="text-sm text-muted">
        Scan the code with your authenticator app, or type the setup key. Then enter the code it
        shows.
      </p>
      <AuthenticatorLink uri={setup.uri} rows={rows} />
      <div>
        <p className="field-label">Setup key</p>
        <p className="select-all break-all font-mono text-sm tracking-widest">
          {grouped(setup.secret)}
        </p>
      </div>
      {tokenPolicy}
      <CodeForm
        recovery={false}
        confirm
        label="Confirm the Authenticator App"
        cancel="Cancel"
        error={error}
        blocked={busy}
        confirmDisabled={confirmDisabled}
        onCode={(code) => attempt(() => onCode(code))}
        onCancel={onClose}
      />
      <p className="text-xs text-muted">
        Other devices signed in to this account have to sign in again.
      </p>
    </Frame>
  );
}

/** Names and registers a new security key or passkey. */
export function KeyDialog({
  open,
  passkeys,
  tokenPolicy,
  confirmDisabled,
  onAdd,
  onClose,
}: {
  open: boolean;
  /** The server offers passkey sign-in: the key may sign in on its own. */
  passkeys: boolean;
  tokenPolicy?: ReactNode;
  confirmDisabled?: boolean;
  /** `signIn`: register a passkey that signs in without a password (rsauth ADR-015). */
  onAdd: (label: string, signIn: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const id = useId();
  const [label, setLabel] = useState("");
  const [signIn, setSignIn] = useState(false);
  const { busy, error, attempt } = useAttempt();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || confirmDisabled) return;
    const chosen = signIn && passkeys;
    void attempt(() => onAdd(label || (chosen ? "Passkey" : "Security key"), chosen));
  };
  return (
    <Frame open={open} label="Add Security Key" onClose={busy ? () => undefined : onClose}>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-muted">
          A security key, or a passkey on this phone or computer, confirms sign-in after your
          password. Other devices signed in to this account have to sign in again.
        </p>
        <div>
          <label htmlFor={id} className="field-label">
            Name
          </label>
          <input
            id={id}
            className="text-field"
            maxLength={64}
            autoComplete="off"
            placeholder="Security key"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            data-autofocus
          />
        </div>
        {passkeys && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={signIn}
              onChange={(event) => setSignIn(event.target.checked)}
            />
            <span>
              Use it to sign in (passkey)
              <span className="block text-xs text-muted">
                Signs in without your user name or password. The key must ask for your PIN,
                fingerprint, or face. A key added before has to be removed and added again for this.
              </span>
            </span>
          </label>
        )}
        {tokenPolicy}
        <Failure error={error} />
        <div className="sheet-actions pt-1">
          <button type="button" className="secondary-button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={busy || confirmDisabled}>
            {busy ? "Touch your key..." : "Add key"}
          </button>
        </div>
      </form>
    </Frame>
  );
}

/** New recovery codes, shown once, with copy and download. */
export function CodesDialog({
  open,
  account,
  codes,
  onClose,
}: {
  open: boolean;
  account: Account;
  codes: string[];
  onClose: () => void;
}) {
  const text = codes.join("\n");
  const download = () => {
    const body = `Taskies recovery codes for ${account.name} (${account.url})\nEach works once.\n\n${text}\n`;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([body], { type: "text/plain" }));
    link.download = "taskies-recovery-codes.txt";
    link.click();
    // Revoked once the browser has started the download; revoking at once can cancel it.
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  return (
    // Escape and a click outside do nothing: the codes are shown once, so only "I saved them" closes.
    <Frame open={open} label="Recovery Codes" onClose={() => undefined}>
      <p role="alert" className="flex items-start gap-2 text-sm">
        <LuTriangleAlert aria-hidden size={18} className="mt-0.5 shrink-0 text-overdue" />
        <span>
          Shown only now. Save them somewhere safe: each signs in once when you lose your phone or
          key. Older codes no longer work.
        </span>
      </p>
      <output
        aria-label="Recovery Codes"
        className="grid select-all grid-cols-2 gap-x-4 gap-y-1 rounded-lg bg-hover p-3 text-center font-mono text-sm"
      >
        {codes.map((code) => (
          <span key={code}>{code}</span>
        ))}
      </output>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="secondary-button"
          onClick={() => void navigator.clipboard?.writeText(text)}
        >
          Copy
        </button>
        <button type="button" className="secondary-button" onClick={download}>
          Download as a File
        </button>
      </div>
      <div className="sheet-actions pt-1">
        <button type="button" className="primary-button" onClick={onClose} data-autofocus>
          I saved them
        </button>
      </div>
    </Frame>
  );
}
