# UI Verification with Maestro

Maestro E2E flows let agents verify app UI after code changes. Flows live in `packages/app/.maestro/`.

### Prerequisites

```bash
# Install Maestro (one-time)
curl -Ls "https://get.maestro.mobile.dev" | bash

# Boot a simulator
xcrun simctl boot <device-id>   # e.g. xcrun simctl list devices available

# Build + install the chroxy dev client once (flows target com.blamechris.chroxy;
# Expo Go can no longer load the app — native modules)
cd packages/app && npx expo run:ios

# Start Metro dev server (from packages/app/)
npx expo start

# Session/chat flows need the mock server on port 9876
bash packages/app/.maestro/scripts/start-mock-server.sh
```

### Running Flows

```bash
export PATH="$PATH:$HOME/.maestro/bin"

# Full green gate (recommended) — each flow in its OWN maestro process (#6091).
# Reliable on a single simulator over long runs: avoids the XCUITest instability
# that accumulates when all the flows share one process (run-all.yaml). Parses the
# flow inventory from run-all.yaml, starts/reuses the mock server, retries a
# failing flow once (env flakiness vs real defect), prints a pass/fail summary.
bash packages/app/.maestro/scripts/run-all-sequential.sh --device <device-id>

# Single-process run of all flows (fine on stable hosts / for a quick pass, but
# flaky over long single-simulator runs — see #6091).
maestro test --device <device-id> packages/app/.maestro/run-all.yaml

# Run a single flow
maestro test --device <device-id> packages/app/.maestro/connect-screen.yaml
```

### After App Changes — Verification Workflow

When you modify app components (screens, UI elements, styling), verify with Maestro:

1. Ensure a simulator is booted and Metro is running
2. Run the relevant flow(s) — screenshots are saved to `packages/app/`
3. Read the screenshot PNGs with the Read tool to visually verify correctness
4. Delete screenshots when done (they're gitignored)

### Available Flows

| Flow | What it verifies |
|------|------------------|
| `connect-screen.yaml` | ConnectScreen elements: title, QR button, LAN scan, manual entry, port |
| `manual-connect.yaml` | Manual entry form, URL input, Connect → optimistic SessionScreen + reconnect banner on unreachable server, header Disconnect back to ConnectScreen |
| `lan-scan.yaml` | LAN scan trigger, in-progress or results state (scan can finish near-instantly) |
| `chat-todolist.yaml` | TodoList renderer end-to-end (mock-server emits TodoWrite tool_use+tool_result, entry expands, structured TodoList renders with testIDs) |
| `chat-websearch.yaml` | WebSearch structured renderer (mock-server emits WebSearch tool_start+tool_result via `show-websearch`, entry expands, `WebSearchResultList` renders title/domain/snippet rows; asserts the fixture's `javascript:` result produced no row) |
| `chat-webfetch.yaml` | WebFetch structured renderer (`show-webfetch` trigger → source-URL link + markdown-formatted body) |
| `compaction-marker.yaml` | CompactionMarker render (`show-compaction` trigger → `compact_boundary` system event → "Context compacted" headline + token delta + trigger) |
| `folder-trust.yaml` | Per-folder trust (`show-folder-trust` trigger → untrusted strip → Review dialog lists the MCP server → Trust → trusted confirmation strip (no Stop trusting) → header folder icon → Stop trusting dialog → untrusted strip; the mock answers `trust_folder` / `untrust_folder`) |
| `run-all.yaml` | Runs every flow sequentially — see its commented list for the full per-flow inventory (session, plan approval, AskUserQuestion, terminal, reconnect, disconnected-permission no-op, diff inline-comment, WebSearch/WebFetch renderers, compaction marker, …) |

### Fixture Seeding for Structured Renderers

Tests for chat message renderers (TodoList, future MCP tools, `tool_input_delta`, etc.) seed fixtures via **mock-server trigger phrases** rather than an in-app debug menu. The pattern:

1. The Maestro flow types a trigger phrase (e.g. `show-todos`) into the chat input.
2. `mock-server.mjs` detects the phrase in its `case 'input'` handler and emits the corresponding `tool_start` + `tool_result` pair on the WebSocket.
3. The app processes these through `store-core/handlers/{handleToolStart,handleToolResult}` — the production wire path — and lights up the renderer.
4. The flow taps the bubble to expand and asserts on `testID` props (`todo-list-header`, `todo-list-item-<id>`, etc.).

Adding a new renderer to the suite:

- Add a `text.includes('<phrase>')` branch alongside the `show-todos` block in `mock-server.mjs` that emits the right `tool_start`/`tool_result` for the renderer.
- Add `testID` props to the renderer's key elements if not already present.
- Add `<renderer>.yaml` using `setup/ensure-session-screen.yaml`, the input + send sequence, an `extendedWaitUntil` for the bubble header, tap-to-expand, and `assertVisible: id:` checks.
- Add the new flow to `run-all.yaml`.

This keeps the app dependency-free (no debug menu, no URL scheme handler) and tests the same path production tool messages take.

### Gotchas

- **For a full multi-flow gate, prefer `scripts/run-all-sequential.sh`** (each flow in its own maestro process) over `run-all.yaml` on a single simulator — the single-process `run-all.yaml` accumulates XCUITest instability and crashes non-deterministically mid-flow (`kAXErrorInvalidUIElement` / abrupt termination) over long runs (#6091). Never pass multiple `.yaml` files to one `maestro test` — that runs them in parallel and breaks on one simulator.
- **Dev-client menu + onboarding** can appear on launch — flows dismiss them with `optional: true` taps (the dev menu's "Continue" sheet / a top-of-screen tap, then onboarding "Skip"); expect these as WARNED/SKIPPED steps in green runs
- **Flow `name:` must not contain "/"** — Maestro derives report filenames from it; a slash crashes standalone runs with FileNotFoundException
- **`wait` is not a valid command** — use `waitForAnimationToEnd` or `extendedWaitUntil`
- **Emoji/icon text matching** is unreliable — prefer `testID` anchors; an `accessibilityLabel` overrides the visible text in Maestro's matcher, and accessible containers flatten children so exact text matches need `.*wildcards.*`
- **Screenshots save to CWD** — always clean up after verification
- **Device compatibility** — tested on iPhone 16 Pro (iOS 18.6), portrait only; iPad and Android are untested (tap coordinates may differ)

