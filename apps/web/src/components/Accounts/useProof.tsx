import { ProofDialog } from "@web/components/Accounts/TwoStep";
import { mfaStatus, type Proof, stepUpOptions } from "@web/sync/auth";
import { signInKey, supportsSignInKeys } from "@web/sync/webauthn";
import { type ReactNode, useState } from "react";

/** A factor prompt waiting for the person. */
type Asking = {
  again: boolean;
  code: boolean;
  recovery: boolean;
  key?: () => Promise<Proof>;
  resolve: (proof: Proof) => void;
  reject: (error: Error) => void;
};

function cancelled(): Error {
  const error = new Error("Cancelled.");
  error.name = "Cancelled";
  return error;
}

/**
 * Asks for whichever second factor the account has and this device can give: `ask` for `stepped`,
 * and the `dialog` to render. A cancelled prompt fails as `Cancelled`.
 */
export function useProof(
  url: string,
  token: string
): {
  ask: (again: boolean, session?: string) => Promise<Proof>;
  dialog: ReactNode;
} {
  const [asking, setAsking] = useState<Asking | null>(null);
  const ask = async (again: boolean, session = token) => {
    const status = await mfaStatus(url, session);
    const factors = status?.factors ?? [];
    const codes = status?.recoveryCodes ?? 0;
    const key =
      factors.includes("webauthn") && supportsSignInKeys(url)
        ? async () => ({ credential: await signInKey(await stepUpOptions(url, session)) })
        : undefined;
    return new Promise<Proof>((resolve, reject) =>
      setAsking({
        again,
        code: factors.includes("totp") || codes > 0,
        recovery: codes > 0,
        key,
        resolve,
        reject,
      })
    );
  };
  const dialog = asking && (
    <ProofDialog
      open
      again={asking.again}
      code={asking.code}
      recovery={asking.recovery}
      onKey={asking.key}
      onProof={(proof) => {
        setAsking(null);
        asking.resolve(proof);
      }}
      onCancel={() => {
        setAsking(null);
        asking.reject(cancelled());
      }}
    />
  );
  return { ask, dialog };
}
