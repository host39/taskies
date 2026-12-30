# Taskies: MCP

`taskies-mcp`, the MCP server for AI apps. It is a sync client of the API, like the other apps, and runs the tools of `packages/tools` on the records it syncs ([docs/mcp.md](../../docs/mcp.md)).

| Mode | Runs |
| --- | --- |
| stdio | On the device: unlocks the end-to-end encryption vault and works on decrypted records |
| `taskies-mcp http` | Hosted OAuth connector for accounts the API can open. It requests keys per tool. Use stdio for end-to-end encrypted accounts. |
