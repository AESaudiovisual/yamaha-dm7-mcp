# Security review (red team / blue team)

| Attack | Severity | Response |
|---|---|---|
| Line break or quote in a name injects a second RCP command | CRITICAL | HARDEN: refused before sending, test added |
| Late reply after a timeout matched to the next request | HIGH | HARDEN: socket reset on timeout |
| Raw parameter tool bypasses the gain step limit | HIGH | HARDEN: raw head-amp writes blocked outside full mode, test added |
| Write replayed after reconnect, minutes later | HIGH | HARDEN: no queue across disconnects, test added |
| Model switches itself to safe mode | MEDIUM | MITIGATE: DM7_MAX_MODE cap, tool description |
| Protocol details wrong on real firmware | HIGH | ACCEPT for 0.1: stated in README, field checklist |
| RCP unauthenticated on the network | MEDIUM | ACCEPT: inherent to the console, documented |
| Console connection slots exhausted | MEDIUM | MITIGATE: dm7_disconnect, field checklist item |

Verdict: proceed with caution - publish as 0.1 beta, read-only default.
