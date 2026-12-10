# AI Helper

Issue #14. A chat inside Taskies that reads and changes tasks, with an AI provider the person picks and pays for. It runs on the device: the app calls the provider directly and runs the requested actions locally, so it works the same for local-only projects, CalDAV accounts and end-to-end encrypted accounts.

## Providers

Settings > AI helper adds one or more providers, each with a kind, a name, a model, an optional base URL and an API key:

| Kind | API | Notes |
| --- | --- | --- |
| Anthropic | Messages API through `@anthropic-ai/sdk` (`assistant/anthropic.ts`) | Default model `claude-opus-5-5`; server-side fallbacks on for the models that take them; browsers use the SDK's direct browser access |
| OpenAI | Chat Completions with streaming (`assistant/openai.ts`) | Base URL defaults to `https://api.openai.com/v1` |
| Self-hosted | The same API at the server's base URL | Ollama, vLLM, LM Studio, llama.cpp server, LocalAI; the key is optional |

"Test connection" sends a one-word request and shows the provider's error when the key, URL or model is wrong. The default provider is used for new conversations, and the chat can switch providers at any time.

Provider names, models and URLs are kept in local storage. API keys are kept with the device's sync credentials (the `secrets` store, ids `ai:<provider id>`): never synced and never in backups. Moving all of them to the system keychain is planned (`packages/native/README.md`, "Data").

In a browser, a provider must allow requests from the page (CORS). Anthropic does through the SDK's opt-in; a self-hosted server may need its allowed origins set (for Ollama, `OLLAMA_ORIGINS`). The desktop and phone apps send requests through the app, so CORS does not apply there.

## How It Works

- **Tools.** The helper uses the MCP tools (`packages/tools`, [mcp.md](./mcp.md)) through `@taskies/wasm/tools`: the same capabilities as external MCP clients, written once. `tools/list` gives the model the tool definitions.
- **Loop.** `assistant/assistant.ts` sends the conversation, runs the tool calls in order, and sends the results back, for at most 12 model calls per message. A reply that was cut off or declined runs no tools.
- **Dry run and confirmation.** Each call runs first on a copy of the records. A call that deletes (`delete_task`) or writes more than 5 records waits for the person to confirm in a dialog. A declined call tells the model so and changes nothing.
- **Undo and sync.** Every applied call is one undo step labelled "Changed by the AI helper", stored and synced like any edit.
- **Privacy.** Only what the tools return for the model's questions is sent to the provider. Projects can be hidden from the helper in Settings; their sections, tasks, time entries and attachments are left out of what the tools read. The chat shows a notice that task data goes to the provider unless it is self-hosted.
- **History.** The conversation and a log of the changes the helper made or proposed (time, tool, summary, applied or declined) are kept in local storage on the device, with buttons to clear each.

## Entry Points

The sidebar's "AI helper" opens the chat (`/assistant`). The task panel's "Ask AI" opens it with the task named in the message box.

## Not Yet

Other providers (Gemini, Mistral, OpenRouter) can use the self-hosted kind when they offer an OpenAI-compatible API. Projects, sections, labels, reminders, attachments and backups have no tools yet (see [mcp.md](./mcp.md), "Not Yet"), so the helper cannot change them.
