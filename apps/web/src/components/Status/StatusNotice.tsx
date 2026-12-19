import type { ReactNode } from "react";
import { LuCircleAlert, LuLoaderCircle } from "react-icons/lu";

export function StatusNotice({
  tone,
  title,
  children,
  className = "",
}: {
  tone: "loading" | "error";
  title?: string;
  children?: ReactNode;
  className?: string;
}) {
  const loading = tone === "loading";
  const Icon = loading ? LuLoaderCircle : LuCircleAlert;
  return (
    <div
      className={`status-notice ${className}`}
      data-tone={tone}
      role={loading ? "status" : "alert"}
    >
      <Icon aria-hidden size={18} className="status-notice-icon" />
      <div className="min-w-0">
        {title && <div className="font-semibold text-fg">{title}</div>}
        {children && <div className={title ? "mt-1" : undefined}>{children}</div>}
      </div>
    </div>
  );
}
