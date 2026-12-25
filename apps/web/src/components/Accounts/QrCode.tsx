import { loadCrypto, qrCode } from "@taskies/wasm/crypto";
import { useEffect, useState } from "react";

/** Only authenticator links may become a QR code or navigation target. */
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
      {rows ? <QrSvg rows={rows} /> : <QrCode uri={link.href} />}
      <a href={link.href} className="secondary-button block w-full text-center">
        Open in Authenticator App
      </a>
    </>
  );
}

/** The QR code of a setup link, drawn as SVG on this device. */
function QrCode({ uri }: { uri: string }) {
  const [rows, setRows] = useState<boolean[][] | null>(null);
  useEffect(() => {
    let live = true;
    // Without the module, or for a link too long to encode, the setup key alone remains.
    loadCrypto()
      .then(() => qrCode(uri))
      .then(
        (drawn) => live && setRows(drawn),
        () => undefined
      );
    return () => {
      live = false;
    };
  }, [uri]);
  if (!rows) return null;
  return <QrSvg rows={rows} />;
}

/** QR modules as one SVG path, with the four-module quiet zone scanners need. */
function QrSvg({ rows }: { rows: boolean[][] }) {
  const side = rows.length + 8;
  const path = rows
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : "")))
    .join("");
  return (
    <svg
      role="img"
      aria-label="QR Code for the Authenticator App"
      viewBox={`0 0 ${side} ${side}`}
      shapeRendering="crispEdges"
      className="mx-auto block size-48 rounded-lg bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}
