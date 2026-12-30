// Writes copilot-plugins.json for the modules in FOLDER. The tools come from the modules
// themselves, so what a user reviews in Copilot is what the module answers.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const folder = process.argv[2];
const MAX_SIZE = 4 * 1024 * 1024;
const cargo = readFileSync(path.resolve(import.meta.dirname, "../Cargo.toml"), "utf8");
const version = /^version = "(.*)"$/m.exec(cargo)[1];

/** What a module answers to one MCP request that needs nothing from the host. */
async function ask(bytes, method) {
  let answer;
  const text = (pointer, length) =>
    new TextDecoder().decode(new Uint8Array(instance.exports.memory.buffer, pointer, length));
  const none = () => {
    throw new Error("The module asked for more than its tools need.");
  };
  const copilot = {
    send: (pointer, length) => {
      answer = JSON.parse(text(pointer, length));
    },
    request: none,
    now: none,
    random: none,
  };
  const { instance } = await WebAssembly.instantiate(bytes, { copilot });
  const message = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method }));
  const pointer = instance.exports.copilot_allocate(message.length);
  new Uint8Array(instance.exports.memory.buffer, pointer, message.length).set(message);
  instance.exports.copilot_receive(pointer, message.length);
  return answer.result;
}

async function entry(id, name, description) {
  const file = `${id}.wasm`;
  const bytes = readFileSync(path.join(folder, file));
  if (bytes.length > MAX_SIZE) throw new Error(`${file} is over Copilot's 4 MB.`);
  const { tools } = await ask(bytes, "tools/list");
  return {
    id,
    type: "wasm",
    name,
    description,
    version,
    path: file,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    address: "The address of your Taskies",
    secrets: [
      { name: "username", label: "Username or Email Address" },
      { name: "password", label: "Password", optional: true },
      { name: "email-code", label: "Email Code (Enter SEND to Request One)", optional: true },
      { name: "captcha-response", label: "CAPTCHA Response", optional: true },
      { name: "second-factor", label: "Authenticator or Recovery Code", optional: true },
      {
        name: "passphrase",
        label: "Passphrase or Recovery Key for Only My Devices",
        optional: true,
      },
    ],
    tools,
  };
}

const manifest = {
  schemaVersion: 1,
  name: "Taskies",
  plugins: [
    await entry(
      "taskies",
      "Taskies",
      "Read and manage your tasks. It runs on your device, which keeps the key of an encrypted account."
    ),
    await entry(
      "taskies-read-only",
      "Taskies (Read Only)",
      "Read your tasks without changing them. It runs on your device, which keeps the key of an encrypted account."
    ),
  ],
};
writeFileSync(path.join(folder, "copilot-plugins.json"), `${JSON.stringify(manifest, null, 2)}\n`);
