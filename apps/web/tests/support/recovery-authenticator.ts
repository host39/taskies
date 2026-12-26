// Adapted from atb00ker/template-rust-init@1d85d006, recovery-fixture.mjs.
import { createHmac } from "node:crypto";

// RFC 6238 test authenticator for the disposable account's enrolled secret.
export function totp(secret: string, slot: number) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = Array.from(secret, (character) =>
    alphabet.indexOf(character).toString(2).padStart(5, "0")
  ).join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(slot));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
