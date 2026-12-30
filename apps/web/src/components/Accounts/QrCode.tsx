import { loadCrypto, qrCode } from "@taskies/wasm/crypto";
import { useEffect, useState } from "react";

/** Only authenticator links may become a QR code or navigation target. */
const AUTHENTICATOR_QR = "QR Code for the Authenticator App";

export function AuthenticatorLink({ uri, rows }: { uri: string; rows?: boolean[][] }) {
  let link: URL | undefined;
  try {
    const target = new URL(uri);
    if (target.protocol === "otpauth:") link = target;
  } catch {
    // The setup key is still shown so the person can enter it manually.
  }
  if (!link) return null;
  return (
    <>
      {rows ? (
        <QrSvg rows={rows} label={AUTHENTICATOR_QR} />
      ) : (
        <QrCode value={link.href} label={AUTHENTICATOR_QR} />
      )}
      <a href={link.href} className="secondary-button block w-full text-center">
        Open in Authenticator App
      </a>
    </>
  );
}

/** The QR code of a setup link, drawn as SVG on this device. */
export function QrCode({ value, label }: { value: string; label: string }) {
  const [rows, setRows] = useState<boolean[][] | null>(null);
  useEffect(() => {
    let live = true;
    // Without the module, or for a link too long to encode, the setup key alone remains.
    loadCrypto()
      .then(() => qrCode(value))
      .then(
        (drawn) => live && setRows(drawn),
        () => undefined
      );
    return () => {
      live = false;
    };
  }, [value]);
  if (!rows) return null;
  return <QrSvg rows={rows} label={label} />;
}

/** QR modules as one SVG path, with the four-module quiet zone scanners need. */
function QrSvg({ rows, label }: { rows: boolean[][]; label: string }) {
  const side = rows.length + 8;
  const path = rows
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : "")))
    .join("");
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${side} ${side}`}
      shapeRendering="crispEdges"
      className="mx-auto block size-48 rounded-lg bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}
