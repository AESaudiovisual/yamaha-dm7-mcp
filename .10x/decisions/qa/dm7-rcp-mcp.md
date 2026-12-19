# qa - dm7-rcp-mcp

19 end-to-end tests through a real MCP stdio client against the simulator: modes, dry run, ceiling, gain step, injection, feedback, scenes, sends, batch atomic validation, meters, link loss and reconnect. Bugs found and fixed: connected before handshake end; unconfirmed write not flagged as error. Gap: no hardware test yet.
