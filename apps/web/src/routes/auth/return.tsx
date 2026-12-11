import { log } from "@web/logging";
import { listenReturn } from "@web/sync/return";
import { useEffect } from "react";
import { useNavigate } from "react-router-dom";

/**
 * In the Tauri apps: opens the sign-in callback page when the system browser hands the OpenID
 * Connect provider's answer back (`@web/sync/return`). Renders nothing.
 */
export function AppReturn() {
  const navigate = useNavigate();
  useEffect(() => {
    let live = true;
    let stop: (() => void) | undefined;
    listenReturn((route) => navigate(route))
      .then((unlisten) => {
        if (live) stop = unlisten;
        else unlisten();
      })
      .catch((error: unknown) => log("warn", "web.oidc.listen.failed", { error: String(error) }));
    return () => {
      live = false;
      stop?.();
    };
  }, [navigate]);
  return null;
}
