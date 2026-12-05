import type { ReactNode } from "react";
import { LuTriangleAlert, LuX } from "react-icons/lu";

type BannerProps = {
  children: ReactNode;
  onDismiss: () => void;
};

/** A notice across the top of the main area. */
export function Banner({ children, onDismiss }: BannerProps) {
  return (
    <div
      role="status"
      className="flex items-start gap-3 border-b border-line bg-active px-4 py-2.5 text-sm text-fg"
    >
      <LuTriangleAlert aria-hidden className="mt-0.5 shrink-0 text-accent-text" size={16} />
      <p className="flex-1">{children}</p>
      <button
        type="button"
        aria-label="Dismiss notice"
        className="icon-button -my-1.5 pointer-coarse:-my-2.5 pointer-coarse:-mr-2"
        onClick={onDismiss}
      >
        <LuX aria-hidden size={16} />
      </button>
    </div>
  );
}
