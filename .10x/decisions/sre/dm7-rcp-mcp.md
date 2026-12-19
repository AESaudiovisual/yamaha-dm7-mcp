# sre - dm7-rcp-mcp

Runbook: dm7_status first; 'Cannot reach console' -> check For Mixer Control IP and cabling; repeated timeouts -> another controller may hold the slots, use dm7_disconnect on idle clients; in doubt on a show -> DM7_MAX_MODE=readonly. Observability: stderr log, DM7_LOG_FILE audit, DM7_DEBUG wire trace.
