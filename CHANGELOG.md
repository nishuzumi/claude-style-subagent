# Changelog

## 0.1.2 — 2026-07-28

- Fix concurrent Pi instances in one directory interfering through the shared `runs.json`: instances listed each other's subagents, overwrote each other's state on every change, cleaned up each other's history, and could revive a run another instance still had live, appending two conversations into one session transcript.
- Scope persisted state per Pi instance, with takeover of instances that are no longer running (dead pid or stopped heartbeat) so restart history is preserved, and atomic claiming so two instances starting at once cannot claim the same history.
- Migrate existing `runs.json` history into the new per-instance layout on first start.
- Add a session file lock so a session file can never be opened by two live instances.

## 0.1.1 — 2026-07-15

- Fix session replacement rebinding against an invalidated main session, which caused unrelated extensions to receive stale contexts after `/new`, `/fork`, or `/resume`.
- Add an interactive regression test covering extension rebinding after `/new`.

## 0.1.0 — 2026-07-12

- Add controllable in-process Pi subagents through `agents`.
- Add the interactive Agents dock, `/agents` manager command, and real-session foreground switching.
- Bundle a read-only `reviewer` profile.
- Add persisted run history and session revival.
- Add `agent_wait` for single-shot print and JSON modes.
- Add hermetic Faux Provider, VirtualTerminal, and stock Pi CLI coverage.
- Publish under the `claude-style-subagent` package name.
