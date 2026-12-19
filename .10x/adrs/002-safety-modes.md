# ADR-002: Read-only by default, capped safe mode

**Status:** Accepted
**Date:** 2026-12-19
**Feature:** dm7-rcp-mcp
**Author:** 10x-Team (Architect + Staff Engineer)

## Context
An LLM can misread a request; on a live console a wrong fader or gain is audible to an audience.

## Decision
Three modes (readonly default, safe, full) with a configuration cap (DM7_MAX_MODE). Safe mode enforces a level ceiling, a gain step, a batch limit and blocks scene store. All commands of a call are validated before the first is sent. Writes are never queued across a reconnect.

## Alternatives Considered
| Alternative | Pros | Cons | Why Not |
|---|---|---|---|
| Confirmation prompt only (client side) | Simple | Depends on client settings | Not a guarantee |
| No limits, trust the operator | Flexible | One bad call can hurt | Unacceptable live |

## Consequences
### Positive
- A misunderstanding in the default configuration changes nothing.
### Negative
- Extra step (dm7_set_mode) before the first write.
### Risks
- The model can switch to safe mode itself. Mitigation: DM7_MAX_MODE=readonly for monitoring-only setups; tool description says to switch only on explicit request.

## Dependencies
- Depends on ADR-001.
