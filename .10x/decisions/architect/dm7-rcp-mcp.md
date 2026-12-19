# architect - dm7-rcp-mcp

Layers: protocol.ts (pure formatting/parsing) -> client.ts (TCP, strict one-request-in-flight queue, NOTIFY cache + change log, reconnect) -> safety.ts (modes and limits) -> server.ts (MCP tools, validate-all-then-send) ; simulator.ts for tests. Failure modes: link loss (pending writes fail, never replayed), timeout (socket reset to resync), ERROR replies (attributed to the single in-flight request). See ADR-001, ADR-002.
