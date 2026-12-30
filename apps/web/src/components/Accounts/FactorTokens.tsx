import type { AccessTokenChoice } from "@web/sync/auth";
import { useId } from "react";

export function FactorTokens({
  asks,
  choice,
  onChoice,
}: {
  asks: boolean;
  choice: AccessTokenChoice | undefined;
  onChoice: (choice: AccessTokenChoice) => void;
}) {
  const name = useId();
  if (!asks) {
    return (
      <p className="text-sm text-muted">
        This change revokes personal access tokens. Programs using one will need a new token.
      </p>
    );
  }
  return (
    <fieldset className="space-y-2 text-sm">
      <legend className="font-semibold">Personal Access Tokens</legend>
      <label className="flex items-center gap-2">
        <input
          name={name}
          type="radio"
          checked={choice === "end"}
          onChange={() => onChoice("end")}
        />
        Revoke Existing Tokens
      </label>
      <label className="flex items-center gap-2">
        <input
          name={name}
          type="radio"
          checked={choice === "keep"}
          onChange={() => onChoice("keep")}
        />
        Keep Existing Tokens
      </label>
    </fieldset>
  );
}
