import type { ReactNode } from "react";
import { NavLink } from "react-router-dom";

type NavItemProps = {
  to: string;
  label: string;
  count: number;
  children: ReactNode;
};

/** A sidebar link; `NavLink` sets `aria-current="page"` on the active one. */
export function NavItem({ to, label, count, children }: NavItemProps) {
  return (
    <li>
      <NavLink
        to={to}
        className={({ isActive }) =>
          `nav-item ${isActive ? "bg-active font-semibold text-accent-text" : "text-fg"}`
        }
      >
        {children}
        <span className="flex-1 truncate">{label}</span>
        {count > 0 && (
          <span className="text-xs text-muted">
            <span className="sr-only">, open tasks: </span>
            {count}
          </span>
        )}
      </NavLink>
    </li>
  );
}
