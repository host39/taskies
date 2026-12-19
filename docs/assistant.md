# AI Helper

Issue #14. A chat inside Taskies that reads and changes tasks, with an AI provider the person picks and pays for. It runs on the device: the app calls the provider directly and runs the requested actions locally, so it works the same for local-only projects, CalDAV accounts and end-to-end encrypted accounts.

## Configuration File

Create a private JSON file named `taskies-config.json`. Only one provider is active. With multiple entries, `defaultProvider` must name the `id` of the provider to use. With a single entry, the default is optional.

```json
{
  "version": 1,
  "defaultProvider": "local",
  "providers": [
    {
      "id": "local",
      "kind": "compatible",
      "name": "Local model",
      "model": "llama3.3",
      "baseUrl": "http://localhost:11434/v1"
    },
    {
      "id": "hosted",
      "kind": "openai",
      "name": "Hosted model",
      "model": "your-model-name",
      "apiKey": "replace-with-your-own-key"
    }
  ]
}
```

| Kind | API | Endpoint and key |
| --- | --- | --- |
| `anthropic` | Anthropic Messages | Defaults to `https://api.anthropic.com`. Requires a key. |
| `openai` | OpenAI Chat Completions with streaming | Defaults to `https://api.openai.com/v1`. Requires a key. |
| `compatible` | OpenAI-compatible Chat Completions with streaming | Set `baseUrl` to the endpoint's API base, often ending in `/v1`. A key is optional. |

Choose a model that supports tools. Every entry needs `id`, `kind`, `name` and `model`. IDs must be unique and use only letters, digits, hyphens and underscores. URLs must use HTTP or HTTPS, with no embedded credentials, query or fragment. An endpoint that uses an API key must use HTTPS, except on loopback. Use the final API URL because provider requests do not follow redirects.

Open **Settings → Device Configuration → Choose Configuration File** and select the file. A configuration file enables the AI Helper, reveals its privacy and history settings, and makes **Ask AI** available on tasks. To update a provider or change the default, edit the file outside Taskies and select it again. To disable the helper, select a file containing `{"version":1,"providers":[]}`. This keeps the conversation and action history on your device. An invalid file leaves the previous configuration in place.

- **Web and installed PWA.** Select the file from your browser's file chooser. You can configure an offline Taskies installation without connecting a Taskies server. Providers must allow requests from the app's web origin (CORS). For Ollama, check `OLLAMA_ORIGINS`.
- **Desktop.** Select the local file using the system chooser. The app sends requests directly to the provider, so browser CORS does not apply.
- **Android.** Place the file somewhere the system Files chooser can read and select it in Taskies. For a provider on another machine, set an endpoint reachable from the phone. `localhost` refers to the phone itself.

### Credentials and upgrades

Taskies reads the selected file locally and stores the configuration and keys in its device-only secrets store. The file and keys are excluded from Taskies sync and backups. Keep the original file private and keep your own secure copy if you need to set up another device. Import does not contact the provider. Authentication and connection errors appear when you send a message.

If you used the older provider settings, your saved keys stay in the device store, but they do not enable the helper by themselves. To reuse a key, put `"useSavedKey": true` in the corresponding file entry instead of `apiKey`. Use the same provider name, kind and base URL as before. Taskies refuses reuse if it cannot match one key or if the endpoint changes. You can also reuse a key from the current installed file by keeping the same ID, kind and endpoint. The configuration file never exports existing keys. To retire a legacy key, revoke it at the provider.

## How It Works

- **Tools.** The helper uses the MCP tools (`packages/tools`, [mcp.md](./mcp.md)) through `@taskies/wasm/tools`: the same capabilities as external MCP clients, written once. `tools/list` gives the model the tool definitions.
- **Loop.** `assistant/assistant.ts` sends the conversation, runs the tool calls in order, and sends the results back, for at most 12 model calls per message. A reply that was cut off or declined runs no tools.
- **Dry run and confirmation.** Each call runs first on a copy of the records. A call that deletes (`delete_task`) or writes more than 5 records waits for the person to confirm in a dialog. A declined call tells the model so and changes nothing.
- **Undo and sync.** Every applied call is one undo step labelled "Changed by the AI helper", stored and synced like any edit.
- **Privacy.** Only what the tools return for the model's questions is sent to the provider. Projects can be hidden from the helper in Settings; their sections, tasks, time entries and attachments are left out of what the tools read. The chat shows a notice that task data goes to the provider unless it is self-hosted.
- **History.** The conversation and a log of the changes the helper made or proposed (time, tool, summary, applied or declined) are kept in local storage on the device, with buttons to clear each.

## Entry Points

The AI Helper button opens the chat (`/assistant`). The task panel's "Ask AI" opens it with the task named in the message box.

## Not Yet

Other providers (Gemini, Mistral, OpenRouter) can use the self-hosted kind when they offer an OpenAI-compatible API. Attachment contents and backups have no tools (see [mcp.md](./mcp.md), "Not Yet"), so the helper cannot read or change them.
