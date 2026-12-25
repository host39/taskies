import { StatusNotice } from "@web/components/Status/StatusNotice";
import { settingsPath } from "@web/routes/path";
import { Link } from "react-router-dom";

/** A separate sign-in leaves the original account and its local tasks on this device. */
export function ReconnectNotice({ message }: { message: string }) {
  return (
    <StatusNotice tone="error" title="Original Account Required">
      <p>{message}</p>
      <Link to={`${settingsPath("accounts")}?add=taskies`} className="mt-2 inline-block underline">
        Add Separate Account
      </Link>
    </StatusNotice>
  );
}
