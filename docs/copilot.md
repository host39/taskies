# Taskies in Copilot

Issue #242. [Copilot](https://github.com/host39/copilot) is a self-hosted chat app. The Taskies plugin gives its chats the [MCP tools](./mcp.md#tools) without an MCP server to host: the tools run as WebAssembly on the device that shows the chat, in Copilot's Linux app, its Android app or a browser. The plugin signs in to Taskies from there, opens the records with the account's key on the device, and seals every change before it leaves ([e2ee.md](./e2ee.md)).

## Set Up

1. In Copilot, open Settings, Plugins, Plugin Sources, choose **Add Source**, and enter `https://github.com/host39/taskies` with the branch `copilot-plugin`. Copilot needs `FEATURE_PLUGINS`, which is on by default.
2. Install **Taskies**, or **Taskies (Read Only)**, which has only the tools that change nothing. The review shows the file's digest and its tools. The same digest is in `copilot-plugins.json` of the [release](https://github.com/host39/taskies/releases).
3. Enter your Taskies address and fill in the [sign-in fields](#sign-in) on the plugin’s settings page. Choose **Allow on This Device**.
4. In a chat, turn Taskies on under Tools. The first tool call starts sign-in. **Keep passwords, codes and keys out of the chat.**

Each device is set up on its own, and again after an upgrade of the plugin.

A browser also needs the Taskies API to accept Copilot's origin. Add it to `CORS_ALLOWED_ORIGINS` ([env.md](./env.md)), for example `CORS_ALLOWED_ORIGINS=https://tasks.example.com,https://copilot.example.com`. Copilot's apps need no such entry.

## Sign-In

Use the address set as [`AUTH_PUBLIC_URL`](./env.md#authentication). Choose one sign-in method in Copilot’s plugin settings.

- **Password.** Enter your username and password. Leave **Email Code** empty. The plugin signs in over OPAQUE, so Taskies never receives the password. It keeps a device token to recognize a device you have used before. If sign-in keeps failing on a new device, try a known device, reset your password or ask an administrator.
- **Email.** Enter your email address and type `SEND` in **Email Code**. Leave **Password** empty. Run a Taskies tool once to request the email. Return to the plugin settings, enter the complete code from the message in **Email Code**, choose **Save** and retry the tool. The plugin checks the code against the configured server before sending it. If the server requires CAPTCHA, open `/auth/captcha` on your Taskies web app and confirm the server address shown in Copilot. Choose **Verify**, copy the response into **CAPTCHA Response**, and send the request again with `SEND` in **Email Code**. Use a fresh response for each request. If you have the code from the previous request, enter `PREVIOUS` followed by a space and the complete code.
- **Two-factor sign-in.** Enter a current authenticator code or an unused recovery code in **Authenticator or Recovery Code** at the same time as your password or the code from the email. If you need to enroll an authenticator, do that in Taskies first.

The plugin consumes passwords and codes once, even if a request fails. To retry, enter the password or request a fresh email code. Include a fresh second factor if required.

## Sessions and Data

Taskies lists this device under Settings, Accounts as “Taskies in Copilot”. Ending that session stops the plugin at its next call. The plugin forgets the session and key and waits for you to sign in again.

Every account stores encrypted records. When the server can open your data, the plugin gets the key automatically. With E2EE enabled, a password sign-in can unlock the [password slot](./e2ee.md#password-slot). If the device still needs a key, enter your passphrase or a recovery key in the plugin settings and retry the tool. This key is separate from a two-factor recovery code.

Copilot’s apps keep the session and data key in the system’s secret store. A browser keeps them in memory until you close or reload Copilot. The previous session remains listed until it ends or expires. The plugin keeps the vault checks for each server and username or email address separately, even after sign-out. After it has seen an end-to-end encrypted vault, it refuses an older or unproven replacement vault.

| After this change in Taskies | Do this in Copilot, on the plugin's tool server |
| --- | --- |
| You replaced the key for an end-to-end encrypted account | Enter your passphrase or a recovery key again |
| You started over in Taskies | Verify the change in Taskies, then choose **Forget on This Device** and set up the plugin again |

## Who Can Read What

| Who | Sees |
| --- | --- |
| The Taskies server | Encrypted records and metadata. The server can open the records unless you enabled E2EE |
| The Copilot server | What the tools return and the arguments of each call, in plain text, since they are part of the chat (a Copilot account with its own end-to-end encryption keeps them sealed). Never the password, the session or the data key |
| The AI provider of the chat | What the tools return |
| The Copilot server, in a browser | **It delivers the page, so a hostile one could take what you enter there.** Use the app if you do not trust the operator with your tasks. Copilot says so before it takes a secret |

Copilot asks before each call unless you set the tool to run by itself. Its server runs that question, so a hostile Copilot server could call the tools without it, on a device where the plugin is allowed and open.

Tool descriptions and results flag record text as data. A shared-list member may have written it. Taskies does not track individual authors. Copilot controls approval of tool calls.

**Read only is a limit of the module**, not of the session: the module does not contain the tools that change data, but its session could. It protects from what a model decides, and not from a harmful plugin, which is what the digest is for.

## Limits

- OpenID Connect, passkeys and security keys require a browser sign-in that can return a session privately to the plugin. Copilot’s [plugin kit](https://github.com/host39/copilot/tree/476c9d5/packages/plugin-kit) has no browser callback or WebAuthn interface. Taskies has no device authorization flow for the plugin. A hosted MCP authorization grants access to the MCP server only. People whose account requires one of these methods can sign in to Taskies directly. Follow [#349](https://github.com/host39/taskies/issues/349) for plugin support.
- The tools work while a device with the plugin is open.
- The records stay in the memory of the plugin and are pulled again after a restart. Nothing of them is written to the device.

## For Developers

| Part | Holds |
| --- | --- |
| `packages/client` | What this plugin and `taskies-mcp` share: sign-in, the vault, sealed records, shared lists, sync, and running a tool. No IO: a client brings its own (`Api`) |
| `apps/copilot/src/session.rs` | What the user entered, what the device keeps, and what to do about an error |
| `apps/copilot/src/plugin.rs` | The module's exports on Copilot's [plugin kit](https://github.com/host39/copilot/tree/main/packages/plugin-kit). Compiled only for WebAssembly |
| `apps/copilot/tests/signin.rs` | Private sign-in fields, email origin checks and two-factor success and failure cases |
| `apps/api/tests/routes/copilot.rs` | The session against a real API: encrypted accounts, ended sessions, and a vault that is gone |

`bash scripts/copilot-plugin.sh FOLDER` builds both modules and writes `copilot-plugins.json`, whose tools it asks the modules for. It fails above Copilot's limit of 4 MB.

The [release workflow](../.github/workflows/release.yml) attaches the three files to the release and replaces the branch `copilot-plugin` with them, which is the source that Copilot reads.
