# Taskies: MCP

`taskies-mcp`, the MCP server for AI apps. It is a sync client of the API, like the other apps, and runs the tools of `packages/tools` on the records it syncs ([docs/mcp.md](../../docs/mcp.md)).

| Mode | Runs |
| --- | --- |
| stdio | On the device: unlocks the end-to-end encryption vault and works on decrypted records |
| `taskies-mcp http` | Hosted on any machine for many people, with its own OAuth sign-in page that also unlocks encrypted accounts; keys stay in memory |
