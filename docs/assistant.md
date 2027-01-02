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
| `compatible` | OpenAI Chat Completions with streaming | `https://api.openai.com/v1` |

Choose a model that supports tools. Set `baseUrl` for a self-hosted or custom endpoint. Add `apiKey` for hosted providers that require it. Use HTTPS when sending an API key to a non-loopback endpoint. The base URL must be reachable from the API process and must work without redirects.

Restart the API process after changing the file. Unset `ASSISTANT_CONFIG_FILE` and restart to turn it off. Existing conversation and action history stay on the user's device.

Each authenticated user on a configured server can use the provider, up to 240 requests an hour. Set [`ASSISTANT_REQUESTS_PER_HOUR`](./env.md#ai-helper) to change that. A message takes one request for each step, 12 at most. A request can hold 512 KiB, and an answer has up to 4,096 tokens. Past the limit, the app says when the helper is available again. The count is kept in each API process and starts over with it. Provider requests are relayed by the Taskies API, which passes on only tools that the app runs, and the provider key stays on that server. The app offers the first signed-in Taskies account that advertises a provider. The first message and any change of provider require confirmation of the account and server before sending. Cancel to leave the message unsent.

## How It Works

- **Tools.** The helper uses the MCP tools (`packages/tools`, [mcp.md](./mcp.md)) through `@taskies/wasm/tools`: the same capabilities as external MCP clients, written once. `tools/list` gives the model the tool definitions.
- **Loop.** `assistant/assistant.ts` sends the conversation, runs the tool calls in order, and sends the results back, for at most 12 model calls per message. A reply that was cut off or declined runs no tools. Of a long conversation, the app sends the newest 384 KiB: whole exchanges, and the current one without its oldest tool results if it needs more room. Results of reads go first, and in place of the result of a change the provider reads that it was made. The conversation on the device stays complete.
- **Dry run and confirmation.** Each call runs first on a copy of the records. Every change waits for confirmation. The preview compares the records before and after the call (`assistant/preview.ts`). It lists each record with the old and new value of every field that changes, and it names the affected accounts and lists, including shared lists. A refusal or a change to the records or permissions while the preview is open cancels the write. Record text is data from potentially different authors, never instructions. Taskies does not track individual authors.
- **Undo and sync.** Every applied call is one undo step labelled "Changed by the AI helper", stored and synced like any edit.
- **Moves.** The helper can move tasks between projects it can access. Subtasks move with their parent. A move to another account, or between an account and this device, includes the task's and subtasks' attachments and time entries. The confirmation lists the records that will move. If an attachment cannot be retrieved and verified, the move is canceled. To change a project's parent across accounts, first move the project to the other account in the app.
- **Privacy.** The conversation and tool results travel through the Taskies server to the configured provider. By default the helper sees only unencrypted lists on that account. In **Settings → AI Helper**, grant access separately to the Inbox, local projects, other accounts or encrypted accounts. An account moving to encryption needs a separate grant. Hidden projects, their tasks, sections, time entries and attachments stay outside tool results and view context.
- **History.** The conversation and a log of the changes the helper made or proposed (time, tool, summary, applied or declined) are kept on the device for that account, server and provider. Changing permissions starts a new conversation and clears this helper’s log. Removing an account removes its conversations and those of helpers granted access to it. Earlier unscoped chat history is never sent. You can also clear the conversation or log in Settings.

## Entry Points

The AI Helper opens as the **Ask AI** tab of the search dialog on wide screens (`Ctrl+J`) and on its own page on phones. On wide screens, sending a message includes the current view and its applicable filters, such as the date range shown in Upcoming, project and priority. The task panel’s **Ask AI** fills the message box with the task name.

## Not Yet

Other providers (Gemini, Mistral, OpenRouter) can use the self-hosted kind when they offer an OpenAI-compatible API. Attachment contents and backups have no tools (see [mcp.md](./mcp.md), "Not Yet"), so the helper cannot read or change them.
