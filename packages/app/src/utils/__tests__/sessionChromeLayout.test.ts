import { chromeMaxHeight } from '../sessionChromeLayout'

describe('chromeMaxHeight (#8236)', () => {
  it('returns undefined when the container is not measured yet', () => {
    expect(chromeMaxHeight({ containerHeight: 0, keyboardHeight: 300, bottomPadding: 300 })).toBeUndefined()
    expect(chromeMaxHeight({ containerHeight: 0, keyboardHeight: 0, bottomPadding: 34 })).toBeUndefined()
  })

  it('caps to 40% of the space above the keyboard', () => {
    // 800 - 300 = 500 above the keyboard; 40% = 200
    expect(chromeMaxHeight({ containerHeight: 800, keyboardHeight: 300, bottomPadding: 300 })).toBe(200)
  })

  it('accounts for the Android suggestion-bar buffer in bottomPadding', () => {
    // 800 - 348 = 452; 40% = 180.8 -> 180
    expect(chromeMaxHeight({ containerHeight: 800, keyboardHeight: 300, bottomPadding: 348 })).toBe(180)
  })

  it('never goes negative when the keyboard exceeds the container', () => {
    expect(chromeMaxHeight({ containerHeight: 200, keyboardHeight: 500, bottomPadding: 500 })).toBe(0)
  })
})

describe('chromeMaxHeight with the keyboard hidden (#9906)', () => {
  it('caps the chrome to 30% of the container', () => {
    // A 411dp phone in portrait: about 780dp of container below the status bar.
    expect(chromeMaxHeight({ containerHeight: 780, keyboardHeight: 0, bottomPadding: 34 })).toBe(234)
    // 640 * 0.3 = 192
    expect(chromeMaxHeight({ containerHeight: 640, keyboardHeight: 0, bottomPadding: 12 })).toBe(192)
  })

  it('ignores the bottom safe-area padding (it is not a keyboard)', () => {
    const a = chromeMaxHeight({ containerHeight: 800, keyboardHeight: 0, bottomPadding: 12 })
    const b = chromeMaxHeight({ containerHeight: 800, keyboardHeight: 0, bottomPadding: 48 })
    expect(a).toBe(240)
    expect(b).toBe(240)
  })

  it('rounds down to whole dp', () => {
    // 811 * 0.3 = 243.3 -> 243
    expect(chromeMaxHeight({ containerHeight: 811, keyboardHeight: 0, bottomPadding: 34 })).toBe(243)
  })

  it('never lets the chrome take more than 30% of the container at phone heights', () => {
    for (const h of [560, 640, 731, 780, 915]) {
      const cap = chromeMaxHeight({ containerHeight: h, keyboardHeight: 0, bottomPadding: 34 })!
      expect(cap).toBeGreaterThan(0)
      expect(cap / h).toBeLessThanOrEqual(0.3)
    }
  })

  it('treats a non-finite keyboard height as hidden', () => {
    expect(chromeMaxHeight({ containerHeight: 800, keyboardHeight: Number.NaN, bottomPadding: 34 })).toBe(240)
  })
})

import { composerPlaceholder, isNarrowWidth, scrollEdges } from '../sessionChromeLayout';
import { providerPlaceholderName } from '../providerPlaceholderName';
import { PROVIDER_LABELS } from '../../constants/providers';

describe('narrow chrome helpers (#9594)', () => {
  it.each([360, 393, 400, 411, 430])('uses compact chrome at %i dp', (width) => {
    expect(isNarrowWidth(width)).toBe(true);
  });

  it.each([431, 820])('uses wide chrome at %i dp', (width) => {
    expect(isNarrowWidth(width)).toBe(false);
  });

  it('uses wide chrome before the window is measured', () => {
    expect(isNarrowWidth(0)).toBe(false);
  });

  it('reports which edge of the tab strip hides more tabs', () => {
    expect(scrollEdges({ offset: 0, viewport: 300, content: 280 })).toEqual({ left: false, right: false });
    expect(scrollEdges({ offset: 0, viewport: 300, content: 500 })).toEqual({ left: false, right: true });
    expect(scrollEdges({ offset: 100, viewport: 300, content: 500 })).toEqual({ left: true, right: true });
    expect(scrollEdges({ offset: 200, viewport: 300, content: 500 })).toEqual({ left: true, right: false });
  });

  it('uses a short single-line placeholder on narrow screens only', () => {
    const base = { disabled: false, claudeReady: true, turnActive: false, providerName: 'Claude' };
    expect(composerPlaceholder({ ...base, narrow: true })).toBe('Message…');
    expect(composerPlaceholder({ ...base, narrow: false })).toBe('Message Claude…');
    for (const p of [
      composerPlaceholder({ ...base, narrow: true }),
      composerPlaceholder({ ...base, narrow: true, turnActive: true }),
      composerPlaceholder({ ...base, narrow: true, claudeReady: false }),
      composerPlaceholder({ ...base, narrow: true, disabled: true }),
    ]) expect(p.length).toBeLessThanOrEqual(14);
  });

  // #9909 — the placeholder names the session's provider, never a fixed "Claude".
  it.each([
    ['claude-sdk', 'Message Claude…', 'Connecting to Claude…'],
    ['claude-tui', 'Message Claude…', 'Connecting to Claude…'],
    ['docker-byok', 'Message Claude…', 'Connecting to Claude…'],
    ['codex', 'Message Codex…', 'Connecting to Codex…'],
    ['gemini-byok', 'Message Gemini…', 'Connecting to Gemini…'],
    ['openrouter', 'Message OpenRouter…', 'Connecting to OpenRouter…'],
    ['smoke-stub', 'Message…', 'Connecting…'],
    [null, 'Message…', 'Connecting…'],
  ])('names %s in the wide placeholder', (provider, ready, connecting) => {
    const base = { disabled: false, turnActive: false, narrow: false, providerName: providerPlaceholderName(provider) };
    expect(composerPlaceholder({ ...base, claudeReady: true })).toBe(ready);
    expect(composerPlaceholder({ ...base, claudeReady: false })).toBe(connecting);
    // A phone keeps the short form whatever the provider.
    expect(composerPlaceholder({ ...base, claudeReady: true, narrow: true })).toBe('Message…');
  });
});

describe('providerPlaceholderName rejects non-registry ids (#9909)', () => {
  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', '', undefined, null])(
    'returns null for %p without throwing',
    (id) => {
      expect(providerPlaceholderName(id as string | null | undefined)).toBeNull();
    },
  );

  it('returns null for a 500-character id', () => {
    expect(providerPlaceholderName('x'.repeat(500))).toBeNull();
  });

  it('clamps an over-long first word of a registered label to the bound', () => {
    // No shipped label is this long, so register one (own string entry) for the test.
    const registry = PROVIDER_LABELS as Record<string, string>;
    registry['test-long-label'] = `${'A'.repeat(40)} (CLI)`;
    try {
      expect(providerPlaceholderName('test-long-label')).toBe('A'.repeat(24));
    } finally {
      delete registry['test-long-label'];
    }
  });

  it('still names a registered provider, within the length bound', () => {
    expect(providerPlaceholderName('codex')).toBe('Codex');
    expect(providerPlaceholderName('claude-sdk')!.length).toBeLessThanOrEqual(24);
  });
});

import {
  chatShare,
  chromeRegionMaxHeight,
  MIN_COMPOSER_BOTTOM_PADDING,
  MODE_ROW_PADDING,
  NOTICES_BAR_HEIGHT,
  NOTICES_BAR_HIT_SLOP_TOP,
} from '../sessionChromeLayout';
import { MIN_TAP_TARGET } from '../../components/InputBar';

/**
 * #9906 / #9911 — the chat's share of the screen with the chrome folded into the notices
 * bar. Fixed regions, top to bottom: status bar + header, session tab row, view-mode row,
 * composer, bottom inset.
 *
 * MEASURED fixture: iPhone 16 Pro simulator measurement, 2026-12-24 (402x874; the
 * simulator smoke of #9915 + #9916). These are device measurements, not constants from
 * the styles; where the styles do set a floor, the test below checks the measurement
 * against it.
 */
const MEASURED_IPHONE_16_PRO = {
  statusBarAndHeader: 100,
  tabRow: 46,
  viewModeRow: 62,
  composer: 64,
  homeIndicator: 34,
};
const M = MEASURED_IPHONE_16_PRO;
const MEASURED_402 = [M.statusBarAndHeader, M.tabRow, M.viewModeRow, M.composer, M.homeIndicator];

/**
 * DERIVED, NOT MEASURED: the other phones reuse the measured iOS rows (same styles) with
 * assumed system bars. The bottom row is what SessionScreen pads the composer with,
 * max(inset, MIN_COMPOSER_BOTTOM_PADDING).
 *  - Android 411x914 / 360x800, edge-to-edge: status bar 24 and Material 3 header 64
 *    (assumed); gesture-navigation inset 24, 3-button navigation inset 48 (assumed).
 *  - iPhone SE 375x667: status bar 20, header 44, no home indicator (assumed).
 */
const derived = (statusBarAndHeader: number, bottomInset: number) =>
  [statusBarAndHeader, M.tabRow, M.viewModeRow, M.composer, Math.max(bottomInset, MIN_COMPOSER_BOTTOM_PADDING)];
const ANDROID_GESTURE = derived(24 + 64, 24);
const ANDROID_3_BUTTON = derived(24 + 64, 48);
const IPHONE_SE = derived(20 + 44, 0);

describe('the measured fixture against the styles', () => {
  it('is at least what the styles require of each row', () => {
    // View-mode row: MODE_ROW_PADDING above and below 44pt mode buttons.
    expect(M.viewModeRow).toBeGreaterThanOrEqual(2 * MODE_ROW_PADDING + MIN_TAP_TARGET);
    // Composer: its buttons are MIN_TAP_TARGET square.
    expect(M.composer).toBeGreaterThanOrEqual(MIN_TAP_TARGET);
    expect(IPHONE_SE[IPHONE_SE.length - 1]).toBe(MIN_COMPOSER_BOTTOM_PADDING);
  });
});

describe('chat budget with the notices bar (#9906)', () => {
  it('reproduces the measured smoke before the bar: a 232pt chrome left 336pt (38.4%)', () => {
    const { chat, share } = chatShare({ screenHeight: 874, fixedHeights: MEASURED_402, chromeHeight: 232 });
    expect(chat).toBe(336);
    expect(share).toBeCloseTo(0.384, 3);
  });

  it('402x874 (measured rows): the chat gets at least 60% of the screen', () => {
    const { chat, share } = chatShare({ screenHeight: 874, fixedHeights: MEASURED_402, chromeHeight: NOTICES_BAR_HEIGHT });
    expect(chat).toBe(532);
    expect(share).toBeGreaterThanOrEqual(0.6);
  });

  it.each([
    ['411x914 Android, gesture navigation', 914, ANDROID_GESTURE, 594],
    ['360x800 Android, gesture navigation', 800, ANDROID_GESTURE, 480],
  ])('%s (derived, not measured): the chat gets at least 60%% of the screen', (_name, screenHeight, fixedHeights, expectedChat) => {
    const { chat, share } = chatShare({ screenHeight, fixedHeights, chromeHeight: NOTICES_BAR_HEIGHT });
    expect(chat).toBe(expectedChat);
    expect(share).toBeGreaterThanOrEqual(0.6);
  });

  // Flagged, not met: these need height from outside the chrome (see the PR notes).
  it.each([
    ['360x800 Android, 3-button navigation', 800, ANDROID_3_BUTTON, 456, 24],
    ['375x667 iPhone SE', 667, IPHONE_SE, 383, 17.2],
  ])('%s (derived, not measured): short of 60%% by the stated amount', (_name, screenHeight, fixedHeights, expectedChat, shortBy) => {
    const { chat, share } = chatShare({ screenHeight, fixedHeights, chromeHeight: NOTICES_BAR_HEIGHT });
    expect(chat).toBe(expectedChat);
    expect(share).toBeLessThan(0.6);
    expect(screenHeight * 0.6 - chat).toBeCloseTo(shortBy, 1);
  });

  it('a 44pt bar instead (no hit slop) would miss 60% on the measured phone', () => {
    // Why the bar is 36pt and borrows 8pt of hit area from the padding above it.
    expect(chatShare({ screenHeight: 874, fixedHeights: MEASURED_402, chromeHeight: 44 }).share).toBeLessThan(0.6);
  });

  it('reaches a 44pt tap target through the view-mode row padding only', () => {
    expect(NOTICES_BAR_HEIGHT + NOTICES_BAR_HIT_SLOP_TOP).toBeGreaterThanOrEqual(MIN_TAP_TARGET);
    expect(NOTICES_BAR_HIT_SLOP_TOP).toBeLessThanOrEqual(MODE_ROW_PADDING);
  });

  it('gives no chat to a screen that is not measured, and never a negative height', () => {
    expect(chatShare({ screenHeight: 0, fixedHeights: MEASURED_402, chromeHeight: 36 })).toEqual({ chat: 0, share: 0 });
    expect(chatShare({ screenHeight: 200, fixedHeights: MEASURED_402, chromeHeight: 36 }).chat).toBe(0);
  });
});

describe('chromeRegionMaxHeight (#9906)', () => {
  it('keeps bar + region within the keyboard-open cap (#8236 / #8902)', () => {
    const cap = chromeMaxHeight({ containerHeight: 800, keyboardHeight: 300, bottomPadding: 300 })!; // 200
    expect(chromeRegionMaxHeight(cap, NOTICES_BAR_HEIGHT)).toBe(164);
    expect(chromeRegionMaxHeight(cap, NOTICES_BAR_HEIGHT)! + NOTICES_BAR_HEIGHT).toBeLessThanOrEqual(cap);
  });

  it('keeps bar + region within the keyboard-hidden cap, and leaves it alone without a bar', () => {
    const cap = chromeMaxHeight({ containerHeight: 774, keyboardHeight: 0, bottomPadding: 34 })!; // 232
    expect(chromeRegionMaxHeight(cap, NOTICES_BAR_HEIGHT)).toBe(196);
    expect(chromeRegionMaxHeight(cap, 0)).toBe(cap);
  });

  it('never goes negative, and stays uncapped while the container is unmeasured', () => {
    expect(chromeRegionMaxHeight(20, NOTICES_BAR_HEIGHT)).toBe(0);
    expect(chromeRegionMaxHeight(undefined, NOTICES_BAR_HEIGHT)).toBeUndefined();
  });

  describe('a keyboard-open cap smaller than the bar', () => {
    // The container holds the tab row, view-mode row, chrome, chat and composer; the
    // composer's bottom padding holds the keyboard. Room above the keyboard = container -
    // bottom padding, and the keyboard-open cap is 40% of it.
    const insideRows = M.tabRow + M.viewModeRow + M.composer; // measured: 172
    const roomFor = (containerHeight: number, keyboardHeight: number) => containerHeight - keyboardHeight;
    const chatAbove = (room: number, chrome: number) => Math.max(0, room - insideRows - chrome);

    it('starts below 90pt of room above the keyboard', () => {
      expect(chromeMaxHeight({ containerHeight: 389, keyboardHeight: 300, bottomPadding: 300 })).toBe(35); // room 89
      expect(chromeMaxHeight({ containerHeight: 390, keyboardHeight: 300, bottomPadding: 300 })).toBe(NOTICES_BAR_HEIGHT); // room 90
    });

    it('the bar keeps its 36pt, the region gets 0, and the chrome overruns the cap by bar - cap', () => {
      const cap = chromeMaxHeight({ containerHeight: 360, keyboardHeight: 300, bottomPadding: 300 })!; // room 60 -> 24
      expect(cap).toBe(24);
      const region = chromeRegionMaxHeight(cap, NOTICES_BAR_HEIGHT)!;
      expect(region).toBe(0);
      expect(NOTICES_BAR_HEIGHT + region - cap).toBe(12);
    });

    it('takes no chat the layout had: under 90pt of room the fixed rows already leave the chat 0', () => {
      for (const containerHeight of [300, 330, 360, 389]) {
        const room = roomFor(containerHeight, 300);
        const cap = chromeMaxHeight({ containerHeight, keyboardHeight: 300, bottomPadding: 300 })!;
        expect(cap).toBeLessThan(NOTICES_BAR_HEIGHT);
        // Without the bar the chrome could take up to the cap; with it, the bar's 36pt.
        expect(chatAbove(room, cap)).toBe(0);
        expect(chatAbove(room, NOTICES_BAR_HEIGHT + chromeRegionMaxHeight(cap, NOTICES_BAR_HEIGHT)!)).toBe(0);
      }
    });

    it('once the chat has any room above the keyboard, the cap is already above the bar', () => {
      // Chat > 0 needs room > fixed rows + bar; there the cap (40% of room) exceeds the bar.
      const room = insideRows + NOTICES_BAR_HEIGHT + 1;
      const cap = chromeMaxHeight({ containerHeight: room + 300, keyboardHeight: 300, bottomPadding: 300 })!;
      expect(cap).toBeGreaterThan(NOTICES_BAR_HEIGHT);
      expect(chromeRegionMaxHeight(cap, NOTICES_BAR_HEIGHT)! + NOTICES_BAR_HEIGHT).toBeLessThanOrEqual(cap);
    });
  });
});
