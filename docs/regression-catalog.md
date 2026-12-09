# Regression catalog

Use this catalog when changing a user workflow or reviewing a release. The
[feature matrix](feature-matrix.md) describes where features are available.
This page points to the tests that exercise them and the checks that run those
tests.

## Everyday workflows

“Required” refers to the [PR check roster](../CONTRIBUTING.md#branch-protection--ci-policy).
[PR CI](../.github/workflows/ci.yml) also runs advisory and path-filtered jobs.
[Maestro](../.github/workflows/maestro-nightly.yml) builds and installs a bundled
iOS client and runs the [flow inventory](../packages/app/.maestro/run-all.yaml)
against a mock WebSocket server on its nightly schedule. Manual dispatch runs
the full inventory by default or a selected diagnostic flow. The inventory and
workflow files are the source for test selection.

| User journey | Regression proof | Where it runs |
| --- | --- | --- |
| Connect to a daemon and pair a device | [Dashboard load and WebSocket smoke](../packages/server/tests/smoke-test.mjs), [pairing approval handlers](../packages/server/tests/pairing-approval-handlers.test.js), [mobile key exchange](../packages/app/.maestro/key-exchange.yaml) | Required **Server Tests**, advisory **Dashboard Smoke (Playwright)**, nightly **Maestro App E2E** |
| Select a provider, test its credentials, and open a regular or worktree session | [Dashboard submission](../packages/dashboard/src/components/CreateSessionModalSubmit.test.tsx), [mocked credential probes](../packages/server/tests/credential-test.test.js), [stored-key BYOK startup](../packages/server/tests/session-manager-byok-preflight.test.js), [Git worktree lifecycle](../packages/server/tests/session-manager-worktree.test.js) | Required **Dashboard Tests** and **Server Tests** |
| Send a prompt, see the reply, queue input, and stop a turn | [Input delivery](../packages/server/tests/handlers/input-handlers.test.js), [queue order and reconciliation](../packages/store-core/src/handlers/outgoing-queue.test.ts), [dashboard Stop and next-turn state](../packages/dashboard/src/store/turn-ended-by-stop.test.ts), [mobile prompt and mock reply](../packages/app/.maestro/session-messages.yaml). The [dashboard workflow](../packages/server/tests/dashboard-workflow.browser.mjs) drives Chromium against a local daemon with a scripted provider, then verifies reconnect, replay, Stop, and a follow-up turn. | Required **Server Tests**, **Store Core Tests**, and **Dashboard Tests**, nightly **Maestro App E2E**. The daemon-backed dashboard workflow currently runs through its separate local command. |
| Approve a plan or answer a prompt | [Permission pause and resume](../packages/server/tests/ws-permissions-pause-integration.test.js), [mobile plan approval](../packages/app/.maestro/plan-approval.yaml), [mobile question response](../packages/app/.maestro/ask-user-question.yaml), [disconnected prompt stays unanswered](../packages/app/.maestro/permission-disconnected-noop.yaml) | Required **Server Tests** and nightly **Maestro App E2E** |
| Reconnect, recover history, and resume work | The [wire replay test](../packages/server/tests/replay-parity-wire.test.js) checks the server's live and replay frames. [Dashboard](../packages/dashboard/src/store/replay-parity.test.ts) and [app](../packages/app/__tests__/contract-replay-parity.test.ts) consume the same fixtures and check the transcript and cursor replay. [Mobile reconnect](../packages/app/.maestro/reconnect.yaml) proves a second authentication, and the [worktree restart test](../packages/server/tests/session-manager-worktree.test.js) verifies that the same worktree and an uncommitted file survive. | Required **Server Tests**, **Dashboard Tests**, and **App Tests**, plus nightly **Maestro App E2E** |
| Browse files and use the terminal | [Server file operations](../packages/server/tests/ws-server-file-ops.test.js), dashboard quick-open and go-to-definition in the [Chromium smoke](../packages/server/tests/smoke-test.mjs), [mobile file browser](../packages/app/.maestro/session-file-browser.yaml), [mobile terminal view](../packages/app/.maestro/terminal-view.yaml) | Required **Server Tests**, advisory **Dashboard Smoke (Playwright)**, nightly **Maestro App E2E** |

**Protocol Tests** exercises [shared schema and handler contracts](../packages/protocol/tests/handler-coverage.test.js).
**Server Windows Tests** derives its selection from the server suite and
[explicit platform exemptions](../packages/server/scripts/lib/windows-test-set.mjs).
[Coverage reports](coverage.md) describe the instrumented source and report
validation for the server, app, dashboard, and store-core. For this catalog,
a workflow is covered when a test asserts its observable result.

## Installation and release checks

| User journey | Regression proof | Where it runs |
| --- | --- | --- |
| Install the npm packages and invoke Chroxy | [Verify Publish Artifacts](../scripts/verify-publish-artifacts.mjs) packs protocol, store-core, and server, installs them in a clean prefix, checks the CLI version and doctor result, and imports the daemon and library entry points. The [npm procedure](release/npm-publish.md#3-confirm) also checks a published install. | Path-filtered advisory **Verify Publish Artifacts (PR)**, release **Verify Publish Artifacts**, manual npm confirmation |
| Start the container image | [Docker smoke](../scripts/docker-image-smoke.sh) starts the built image and checks health. The release workflow smoke-tests the image before pushing those bytes. | Path-filtered advisory **Docker Image Smoke** on PRs, release **Docker Image** |
| Use the desktop bundle and updater | [Desktop bundle tests](../packages/desktop/scripts/bundle-server.test.sh) check the staged runtime. [Updater feed tests](../scripts/__tests__/updater-feed.test.mjs) and [merge tests](../scripts/__tests__/merge-updater-feeds.test.sh) exercise feed generation and verification. The release builds macOS and Windows bundles and validates the merged updater feed when signing is configured. | Required **Desktop Rust Tests** for same-repo PRs and **Scripts Tests**, plus the [release workflow](../.github/workflows/release.yml) |

The release workflow runs its source test suite and packed-artifact checks
before publishing release artifacts. The following upgrade checks are proposed
coverage gaps.

1. **Previous published daemon to candidate, with saved state.** Use a
   disposable home and pin both artifacts. Create a session with a scripted
   provider, save a conversation, and leave an uncommitted file in a worktree.
   Upgrade, reconnect to the same session, verify that each message appears
   once and the file survives, then complete a follow-up turn. Dropping the
   saved state should make the test fail. Add the reused Docker-volume case
   after the npm case is deterministic.
2. **Mixed client and daemon versions.** Record supported version pairings.
   Exercise the previous mobile client with the candidate daemon and the
   reverse where supported. Check connect, capability negotiation, a turn,
   and reconnect. Include a cached dashboard reconnect separately. The
   [protocol version tests](../packages/protocol/tests/protocol.test.js) and
   [stale bundle tests](../packages/dashboard/src/store/auth-ok-stale-bundle.test.ts)
   cover parts of this behavior in the current checkout.
3. **Installed desktop update and recovery.** Exercise the previous-version
   updater on disposable macOS and Windows environments. Verify the updated
   app launches, reconnects, and preserves fixture state. A failed update
   needs an observable recovery assertion. Existing
   [supervisor rollback tests](../packages/server/tests/supervisor-rollback-circuit-breaker.test.js)
   mock the rollback outcome.

## Add a regression test

1. Start with the user-visible result, such as a reply rendered once after
   reconnect or a restored worktree containing the same file. Add the smallest
   test that crosses the boundary where the bug occurred. Use the shared
   replay fixture when server and client behavior must agree.
2. Keep fixtures deterministic. Use synthetic data, a temporary home and state
   directory, and a mocked or scripted provider. For any test that constructs
   `SessionManager`, pass a temporary state file. Wait for
   observable readiness, a frame, or the fixture’s expected output.
3. Run the new test on the baseline or deliberately break the behavior and
   confirm that the intended assertion fails. Restore the behavior and verify
   the same command passes with the expected cases. Follow the repo’s
   [testing conventions](../AGENTS.md#testing-conventions) and
   [false-green guidance](false-safety-guards.md).
4. Verify the runner discovers the test. Update the canonical flow inventory
   when adding a Maestro flow. For a separate script, record its command and
   whether a workflow invokes it. Link the test and its CI job from the
   relevant catalog row when adding a journey or changing what a job exercises.

### Run focused coverage

Run the commands from the repository root with Node 22 and workspace
dependencies installed. The
[dashboard workflow setup](setup-and-smoke-test.md#7d-does-the-dashboard-complete-a-session-workflow)
lists the Chromium prerequisites. The
[Maestro setup](../AGENTS.md#ui-verification-with-maestro) lists simulator
prerequisites and the sequential runner.

```sh
(cd packages/server && node --import ./tests/_setup.mjs --experimental-test-module-mocks --test tests/credential-test.test.js)
npm run test:dashboard-workflow -w @chroxy/server
npm test -w @chroxy/dashboard -- src/store/replay-parity.test.ts
npm test -w @chroxy/app -- --runTestsByPath __tests__/contract-replay-parity.test.ts
```
