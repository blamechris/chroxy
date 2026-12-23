import { chromeMaxHeight } from '../sessionChromeLayout'

describe('chromeMaxHeight (#8236)', () => {
  it('returns undefined when the keyboard is hidden', () => {
    expect(chromeMaxHeight({ containerHeight: 800, keyboardHeight: 0, bottomPadding: 34 })).toBeUndefined()
  })

  it('returns undefined when the container is not measured yet', () => {
    expect(chromeMaxHeight({ containerHeight: 0, keyboardHeight: 300, bottomPadding: 300 })).toBeUndefined()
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

import { composerPlaceholder, isNarrowWidth, scrollEdges } from '../sessionChromeLayout';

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
    const base = { disabled: false, claudeReady: true, turnActive: false };
    expect(composerPlaceholder({ ...base, narrow: true })).toBe('Message…');
    expect(composerPlaceholder({ ...base, narrow: false })).toBe('Message Claude...');
    for (const p of [
      composerPlaceholder({ ...base, narrow: true }),
      composerPlaceholder({ ...base, narrow: true, turnActive: true }),
      composerPlaceholder({ ...base, narrow: true, claudeReady: false }),
      composerPlaceholder({ ...base, narrow: true, disabled: true }),
    ]) expect(p.length).toBeLessThanOrEqual(14);
  });
});
