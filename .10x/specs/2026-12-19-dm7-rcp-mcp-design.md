# Design - dm7-rcp-mcp

Goal: MCP server to control and monitor Yamaha DM7/DM5 consoles with feedback, safe for live use.

Approach chosen with the user: RCP over TCP with feedback (ADR-001), after an OSC write-only version was rejected.

Components, data flow, error handling and test strategy: see decisions/architect, decisions/qa, ADR-001, ADR-002 and README.

Note: for v0.1 this spec was written after the implementation (project joined mid-flight).
