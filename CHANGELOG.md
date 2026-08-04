# Changelog

## 0.1.5 — 2026-08-04

- Fix a bare model id resolving to a provider without credentials: `model: "kimi-k3"` exists under four providers and picked whichever the catalog listed first, so the child died with `No API key found for moonshotai` while the configured `moonshotai-cn` sat right there. Model names now resolve through Pi's own `resolveCliModel`, and an unauthenticated match is replaced by the same model id from a configured provider.
- Fix an unresolvable model name silently running the child on the parent's model. A name that matches nothing now fails the spawn with the reason.
- Support the `:<thinking>` suffix in model names (e.g. `anthropic/claude-opus-4-5:high`), which previously resolved to nothing.

## 0.1.4 — 2026-08-04

- Fix every `agents action=spawn` with a provider-qualified model failing with `Cannot read properties of undefined (reading 'find')`: Pi replaced the services-level `ModelRegistry` with `ModelRuntime`, so model resolution now uses `services.modelRuntime.getModel()` and `getModels()`.
- Require Pi 0.83.0 for development and testing, so the model-resolution path is covered against the API the extension actually runs on.
- Add a regression test that spawns with a model override distinct from the session default and asserts the child runs on the overridden model.

## 0.1.3 — 2026-07-28

- Fix a subagent that was interrupted by its Pi instance exiting mid-stream being restored as `running`: it stayed in the dock forever, counted as active work, never notified, and could not be prompted. Interrupted runs are now restored as terminated (revivable) with an `interrupted` reason.
- Fix an instance locking itself out of its own subagent session files after the session was replaced (e.g. after compaction), which reported the run as "held by another live pi instance" that was really itself and made foreground switching into it impossible.
- Fix `agents action=kill` reporting success without doing anything on a run restored from history, which left no way to clear a stale row from the dock.
- Keep one persistence identity per Pi process across re-configuration, so a replaced session no longer strands its previous instance file.
- Add an interactive regression test that recovers a subagent left behind by a crashed instance, plus `npm run verify:phantom-run` which reproduces the crash end to end with two real Pi processes.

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
