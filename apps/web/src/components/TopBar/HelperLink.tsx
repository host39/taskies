import { useHelperReady } from "@web/assistant/hooks";
import path from "@web/routes/path";
import { LuSparkles } from "react-icons/lu";
import { Link } from "react-router-dom";

/**
 * The AI helper beside search in the top and bottom bars: a tool, not a list, so it has no place
 * among the views. Nothing shows until a signed-in server offers a provider.
 */
export function HelperLink({ className, size }: { className: string; size: number }) {
  if (!useHelperReady()) return null;
  return (
    <Link to={path.assistant} className={className} aria-label="AI Helper" title="AI Helper">
      <LuSparkles aria-hidden size={size} />
    </Link>
  );
}
