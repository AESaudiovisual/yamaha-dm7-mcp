# security - dm7-rcp-mcp

Threats: command injection through names/addresses (blocked: strict address pattern, quotes/control chars refused, parameter table lookup); prompt-driven loud changes (read-only default, ceiling, gain step, destructive hints); stale writes (never replayed); RCP has no authentication (documented: isolate the control network). No secrets in repo.
