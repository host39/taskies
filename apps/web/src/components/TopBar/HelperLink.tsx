import { useHelperReady } from "@web/assistant/hooks";
import path from "@web/routes/path";
import { LuSparkles } from "react-icons/lu";
import { Link } from "react-router-dom";

/**
 * The AI helper beside search in the top and bottom bars: a tool, not a list, so it has no place
 * among the views. Nothing shows until a provider is set up in Settings.
 */
export function HelperLink({ className, size }: { className: string; size: number }) {
  if (!useHelperReady()) return null;
  return (
    <Link to={path.assistant} className={className} aria-label="AI helper" title="AI helper">
      <LuSparkles aria-hidden size={size} />
    </Link>
  );
}
