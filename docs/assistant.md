# AI Helper

The AI Helper chats about tasks and can apply changes with your permission. A Taskies server administrator configures the model and the app runs its task actions on the device. Sign in to a configured Taskies server to use the helper on web, desktop, or mobile.

## Server Configuration

Set `ASSISTANT_CONFIG_FILE` in the Taskies API server's environment to the path of a private JSON file that the API process can read. For example, a local Ollama instance can use:

```json
{
  "version": 1,
  "kind": "compatible",
  "name": "Team model",
  "model": "llama3.3",
  "baseUrl": "http://localhost:11434/v1"
}
```

| Kind | API | Default base URL |
| --- | --- | --- |
| `anthropic` | Anthropic Messages with streaming | `https://api.anthropic.com/v1` |
| `openai` or `compatible` | OpenAI Chat Completions with streaming | `https://api.openai.com/v1` |

Choose a model that supports tools. Set `baseUrl` for a self-hosted or custom endpoint. Add `apiKey` for hosted providers that require it. Use HTTPS when sending an API key to a non-loopback endpoint. The base URL must be reachable from the API process and must work without redirects.

Restart the API process after changing the file. Unset `ASSISTANT_CONFIG_FILE` and restart to turn it off. Existing conversation and action history stay on the user's device. Device-imported providers from earlier versions are no longer used.

Each authenticated user on a configured server can use the provider. Provider requests are relayed by the Taskies API and the provider key stays on that server. The app uses the first signed-in Taskies account that advertises a provider.

## How It Works

- **Tools.** The helper uses the MCP tools (`packages/tools`, [mcp.md](./mcp.md)) through `@taskies/wasm/tools`: the same capabilities as external MCP clients, written once. `tools/list` gives the model the tool definitions.
- **Loop.** `assistant/assistant.ts` sends the conversation, runs the tool calls in order, and sends the results back, for at most 12 model calls per message. A reply that was cut off or declined runs no tools.
- **Dry run and confirmation.** Each call runs first on a copy of the records. A call that deletes (`delete_task`) or writes more than 5 records waits for the person to confirm in a dialog. A declined call tells the model so and changes nothing.
- **Undo and sync.** Every applied call is one undo step labelled "Changed by the AI helper", stored and synced like any edit.
- **Privacy.** The conversation and tool results travel through the Taskies server to the configured provider. Projects can be hidden from the helper in Settings; their sections, tasks, time entries and attachments are left out of what the tools read. This includes task data you share from encrypted projects.
- **History.** The conversation and a log of the changes the helper made or proposed (time, tool, summary, applied or declined) are kept in local storage on the device, with buttons to clear each.

## Entry Points

The AI Helper opens as the **Ask AI** tab of the search dialog on wide screens (`Ctrl+J`) and on its own page on phones. On wide screens, sending a message includes the current view and its applicable filters, such as the date range shown in Upcoming, project and priority. The task panel’s **Ask AI** fills the message box with the task name.

## Not Yet

Other providers (Gemini, Mistral, OpenRouter) can use the self-hosted kind when they offer an OpenAI-compatible API. Attachment contents and backups have no tools (see [mcp.md](./mcp.md), "Not Yet"), so the helper cannot read or change them.
