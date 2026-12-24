/**
 * #6081 — All manual-disconnect entry points route through disconnectWithQueueGuard.
 *
 * Three UI affordances let the user give up the connection:
 *   1. App.tsx header "Disconnect" button (primary gap closed by #6081)
 *   2. ConnectScreen.tsx auto-connect "Cancel" button (#6081)
 *   3. SessionScreen.tsx reconnect-banner "Disconnect" button (handled by #6080/
 *      refactored in #6081 to delegate to the shared helper)
 *
 * This file verifies (via source-text parsing, following the pattern established
 * in SessionScreenQueuedCountBanner.test.ts) that none of these sites call
 * disconnect() directly — they all go through disconnectWithQueueGuard so the
 * unsent-queue discard warning is consistently shown.
 *
 * SettingsScreen.tsx is intentionally excluded — its disconnect is a settings-
 * reset action, not a "give up the connection" path, and is out of scope.
 */
import * as fs from 'fs';
import * as path from 'path';

const AppSrc = fs.readFileSync(
  path.resolve(__dirname, '../../App.tsx'),
  'utf-8',
);

const ConnectScreenSrc = fs.readFileSync(
  path.resolve(__dirname, '../../screens/ConnectScreen.tsx'),
  'utf-8',
);

const SessionScreenSrc = fs.readFileSync(
  path.resolve(__dirname, '../../screens/SessionScreen.tsx'),
  'utf-8',
);

// #9910 — the header control moved into HeaderDisconnectButton, which routes
// through confirmDisconnect; that helper hands any queued-message case to
// disconnectWithQueueGuard (behaviour in store/disconnectWithQueueGuard.test.ts).
const HeaderButtonSrc = fs.readFileSync(
  path.resolve(__dirname, '../../components/HeaderDisconnectButton.tsx'),
  'utf-8',
);

describe('App.tsx header Disconnect button (#6081, #9910)', () => {
  it('renders HeaderDisconnectButton as the Session headerRight', () => {
    expect(AppSrc).toMatch(/import \{ HeaderDisconnectButton \} from ['"]\.\/components\/HeaderDisconnectButton['"]/);
    expect(AppSrc).toMatch(/headerRight: \(\) => <HeaderDisconnectButton \/>/);
  });

  it('the header button uses confirmDisconnect from the shared guard module', () => {
    expect(HeaderButtonSrc).toMatch(/import \{ confirmDisconnect \} from ['"]\.\.\/store\/disconnectWithQueueGuard['"]/);
    expect(HeaderButtonSrc).toMatch(/onPress=\{confirmDisconnect\}/);
  });

  it('does NOT call useConnectionStore.getState().disconnect() for the header button', () => {
    for (const src of [AppSrc, HeaderButtonSrc]) {
      expect(src).not.toMatch(/useConnectionStore\.getState\(\)\.disconnect\(\)/);
    }
  });
});

describe('ConnectScreen.tsx auto-connect Cancel button (#6081)', () => {
  it('imports disconnectWithQueueGuard', () => {
    expect(ConnectScreenSrc).toMatch(/import \{ disconnectWithQueueGuard \} from ['"]\.\.\/store\/disconnectWithQueueGuard['"]/);
  });

  it('calls disconnectWithQueueGuard() in the Cancel onPress handler', () => {
    expect(ConnectScreenSrc).toMatch(/disconnectWithQueueGuard\(\)/);
  });

  it('does NOT call useConnectionStore.getState().disconnect() in the Cancel handler', () => {
    // The old auto-connect cancel called useConnectionStore.getState().disconnect() inline.
    // After the fix, it should go through the guard instead.
    expect(ConnectScreenSrc).not.toMatch(/useConnectionStore\.getState\(\)\.disconnect\(\)/);
  });
});

describe('SessionScreen.tsx reconnect banner Disconnect (#6081 — DRY refactor of #6080)', () => {
  it('imports disconnectWithQueueGuard', () => {
    expect(SessionScreenSrc).toMatch(/import \{ disconnectWithQueueGuard \} from ['"]\.\.\/store\/disconnectWithQueueGuard['"]/);
  });

  it('handleStopReconnecting is assigned to disconnectWithQueueGuard (no inline copy)', () => {
    expect(SessionScreenSrc).toMatch(/const handleStopReconnecting = disconnectWithQueueGuard/);
  });

  it('reconnect banner still wires Disconnect affordance to handleStopReconnecting', () => {
    // The JSX reference stays the same — only the implementation moved.
    expect(SessionScreenSrc).toMatch(/onPress=\{handleStopReconnecting\}/);
  });

  it('does NOT contain a second inline Alert.alert("Discard unsent messages?" …) copy', () => {
    // There must be exactly zero inline Discard-unsent-messages Alert calls in
    // SessionScreen now that the logic lives in the shared helper.
    const matches = SessionScreenSrc.match(/Alert\.alert\(\s*'Discard unsent messages\?'/g);
    expect(matches).toBeNull();
  });
});
