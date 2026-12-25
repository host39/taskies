# Taskies in Copilot

Issue #242. [Copilot](https://github.com/host39/copilot) is a self-hosted chat app. The Taskies plugin gives its chats the [MCP tools](./mcp.md#tools) without an MCP server to host: the tools run as WebAssembly on the device that shows the chat, in Copilot's Linux app, its Android app or a browser. The plugin signs in to Taskies from there, opens the records with the account's key on the device, and seals every change before it leaves ([e2ee.md](./e2ee.md)).

## Set Up

1. In Copilot, open Settings, Plugins, Plugin Sources, choose **Add Source**, and enter `https://github.com/host39/taskies` with the branch `copilot-plugin`. Copilot needs `FEATURE_PLUGINS`, which is on by default.
2. Install **Taskies**, or **Taskies (Read Only)**, which has only the tools that change nothing. The review shows the file's digest and its tools. The same digest is in `copilot-plugins.json` of the [release](https://github.com/host39/taskies/releases).
3. On the page that opens, enter the address of your Taskies, your username and password, and, for an encrypted account that the password does not unlock, your encryption passphrase or a recovery key. Choose **Allow on This Device**.
4. In a chat, turn Taskies on under Tools.

Each device is set up on its own, and again after an upgrade of the plugin.

A browser also needs the Taskies API to accept Copilot's origin. Add it to `CORS_ALLOWED_ORIGINS` ([env.md](./env.md)), for example `CORS_ALLOWED_ORIGINS=https://tasks.example.com,https://copilot.example.com`. Copilot's apps need no such entry.

## Sign-In

- **The password is used once.** The plugin signs in over OPAQUE, so Taskies never sees the password, and then deletes it, also when it was wrong. It keeps the session's token, and a device token, so that wrong passwords from elsewhere do not lock it out. The username stays for the next time. The address has to be the server's `AUTH_PUBLIC_URL` ([env.md](./env.md#authentication)): the sign-in is made for it.
- **The session is one of its own.** Settings, Accounts lists it as "Taskies in Copilot". Ending it there stops the plugin at its next call. The plugin then forgets the session and the key, and asks for the password again. A page cannot set `User-Agent`, so the plugin names itself in the header `X-Client-Name`, which the API puts in front of the browser's name.
- **Unlocking.** The [password slot](./e2ee.md#password-slot) opens the vault at sign-in. Without one, the plugin uses the passphrase or recovery key that was entered, and deletes it afterwards. The device keeps the data key. When the account's encryption ended or its key changed, the plugin stops and says what to do. It never goes on in plaintext by itself.
- **Where it is kept.** Copilot's apps keep the session and the key in the system's secret store. A browser keeps them in memory only, so they have to be entered again after Copilot was closed or reloaded. The session of the time before stays in the list until it ends or expires.
- **Key checks** are those of [`taskies-mcp`](./mcp.md#stdio), from the same code. A server that hides the vault, offers an older one or another key is refused, and nothing is read or sent. A device that never opened the account cannot know that it is encrypted ([trust on first use](./e2ee.md#limits)). Entering the passphrase tells it: the plugin then refuses a server that reports no encryption.

| After this change in Taskies | Do this in Copilot, on the plugin's tool server |
| --- | --- |
| The encryption key was replaced | Enter the passphrase or a recovery key again |
| Encryption was turned off, or you use another account | Choose **Forget on This Device** and set the plugin up again |

## Who Can Read What

| Who | Sees |
| --- | --- |
| The Taskies server | Ciphertext and metadata, as with any client of an encrypted account |
| The Copilot server | What the tools return and the arguments of each call, in plain text, since they are part of the chat (a Copilot account with its own end-to-end encryption keeps them sealed). Never the password, the session or the data key |
| The AI provider of the chat | What the tools return |
| The Copilot server, in a browser | **It delivers the page, so a hostile one could take what you enter there.** Use the app if you do not trust the operator with your tasks. Copilot says so before it takes a secret |

Copilot asks before each call unless you set the tool to run by itself. Its server runs that question, so a hostile Copilot server could call the tools without it, on a device where the plugin is allowed and open.

Tool descriptions and results flag record text as data. A shared-list member may have written it. Taskies does not track individual authors. Copilot controls approval of tool calls.

**Read only is a limit of the module**, not of the session: the module does not contain the tools that change data, but its session could. It protects from what a model decides, and not from a harmful plugin, which is what the digest is for.

## Limits

- Accounts with two-factor authentication, and accounts that sign in only with OpenID Connect, email or a passkey, cannot use the plugin yet. [`taskies-mcp`](./mcp.md) serves them.
- The tools work while a device with the plugin is open.
- The records stay in the memory of the plugin and are pulled again after a restart. Nothing of them is written to the device.

## For Developers

| Part | Holds |
| --- | --- |
| `packages/client` | What this plugin and `taskies-mcp` share: sign-in, the vault, sealed records, shared lists, sync, and running a tool. No IO: a client brings its own (`Api`) |
| `apps/copilot/src/session.rs` | What the user entered, what the device keeps, and what to do about an error |
| `apps/copilot/src/plugin.rs` | The module's exports on Copilot's [plugin kit](https://github.com/host39/copilot/tree/main/packages/plugin-kit). Compiled only for WebAssembly |
| `apps/api/tests/routes/copilot.rs` | The session against a real API: encrypted accounts, ended sessions, and a vault that is gone |

`bash scripts/copilot-plugin.sh FOLDER` builds both modules and writes `copilot-plugins.json`, whose tools it asks the modules for. It fails above Copilot's limit of 4 MB.

The [release workflow](../.github/workflows/release.yml) attaches the three files to the release and replaces the branch `copilot-plugin` with them, which is the source that Copilot reads.
