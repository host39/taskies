import { loadCrypto, qrCode } from "@taskies/wasm/crypto";
import { useEffect, useState } from "react";

/** The QR code of a setup link, drawn as SVG on this device. */
export function QrCode({ uri }: { uri: string }) {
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
export function QrSvg({ rows }: { rows: boolean[][] }) {
  const side = rows.length + 8;
  const path = rows
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : "")))
    .join("");
  return (
    <svg
      role="img"
      aria-label="QR code for the authenticator app"
      viewBox={`0 0 ${side} ${side}`}
      shapeRendering="crispEdges"
      className="mx-auto block size-48 rounded-lg bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}
