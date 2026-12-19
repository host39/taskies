import { StatusNotice } from "@web/components/Status/StatusNotice";
import type { ReactNode } from "react";

/** A labelled field of the form. */
export function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      {children}
    </div>
  );
}

/** The failure of the last attempt, announced to screen readers. */
export function Failure({ error }: { error: { message: string } | null }) {
  if (!error) return null;
  return <StatusNotice tone="error">{error.message}</StatusNotice>;
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}
