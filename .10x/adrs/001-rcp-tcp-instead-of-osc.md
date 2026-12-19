# ADR-001: Yamaha RCP over TCP instead of OSC

**Status:** Accepted
**Date:** 2026-12-19
**Feature:** dm7-rcp-mcp
**Author:** 10x-Team (Architect + Staff Engineer)

## Context
The server must read the console state and learn about changes made on the surface. The official DM7 OSC specification (UDP 49900) documents set commands only.

## Decision
Use the Yamaha RCP protocol on TCP 49280 (get/set, OK/ERROR replies, NOTIFY on changes), as the Bitfocus Companion yamaha-rcp module does for DM7.

## Alternatives Considered
| Alternative | Pros | Cons | Why Not |
|---|---|---|---|
| OSC (UDP 49900) | Officially documented for DM7 | No read-back, no delivery confirmation | No feedback |
| Drive Companion through its MCP | Already installed at AES | Indirect, button-oriented, no state model | Wrong abstraction |

## Consequences
### Positive
- Confirmed writes, live state, change log.
### Negative
- No public Yamaha RCP document specific to DM7: parameter table comes from the Companion module.
### Risks
- Firmware changes may alter addresses. Mitigation: table is data (JSON), field checklist in README.

## Dependencies
- Constrains ADR-002 (ERROR replies without request id force serialisation).
