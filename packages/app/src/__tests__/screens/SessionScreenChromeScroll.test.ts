/**
 * #8236 — the chrome above the chat (tools row, search, settings bar, banners)
 * must live in a shrinkable ScrollView so a tall chrome can never push the
 * composer behind the keyboard. No RNTL for SessionScreen in this repo, so this
 * pins the structure via source text; assertions collapse to booleans so a
 * failure cannot dump the whole file (#7340).
 */
import * as fs from 'fs';
import * as path from 'path';

const src = fs.readFileSync(path.resolve(__dirname, '../../screens/SessionScreen.tsx'), 'utf-8');

const open = src.indexOf('testID="session-chrome-scroll"');
const regionStart = open === -1 ? -1 : src.lastIndexOf('<ScrollView', open);
const regionEnd = regionStart === -1 ? -1 : src.indexOf('</ScrollView>', open);
const region = regionStart === -1 || regionEnd === -1 ? '' : src.slice(regionStart, regionEnd);
// #9906 — the chrome items are declared once, above the JSX, and the region renders them.
// The screen's parts (when / render) per id; order, severity and labels are the pure
// sessionChromeItemFacts (utils/__tests__/sessionChromeNotices.test.ts).
const declStart = src.indexOf('const chromeParts: Record<ChromeItemId, ChromeItemPart> = {');
const declEnd = declStart === -1 ? -1 : src.indexOf('// End of the chrome item declarations', declStart);
const decl = declStart === -1 || declEnd === -1 ? '' : src.slice(declStart, declEnd);

describe('SessionScreen chrome scroll region (#8236)', () => {
  it('exists, wrapped in a single ScrollView', () => {
    expect(open !== -1 && regionStart !== -1 && regionEnd !== -1).toBe(true);
    // The region is sliced at the first `</ScrollView>`; a second ScrollView in
    // the file would truncate that slice and make the NOT-contains checks vacuous.
    expect((src.match(/<ScrollView\b/g) || []).length).toBe(1);
  });

  it('is shrinkable and does not grow (flexGrow 0, flexShrink 1)', () => {
    const style = /chromeScroll:\s*\{([^}]*)\}/.exec(src);
    expect(style !== null).toBe(true);
    const body = style ? style[1] : '';
    expect(/flexGrow:\s*0\b/.test(body)).toBe(true);
    expect(/flexShrink:\s*1\b/.test(body)).toBe(true);
    expect(/style=\{\[styles\.chromeScroll/.test(region)).toBe(true);
  });

  it('keeps banner buttons tappable with the keyboard up and nests scrolling', () => {
    expect(/keyboardShouldPersistTaps="handled"/.test(region)).toBe(true);
    expect(/\bnestedScrollEnabled\b/.test(region)).toBe(true);
  });

  it('contains the chrome (tools row, settings bar, web tasks)', () => {
    expect(region.includes('styles.secondaryToolsRow')).toBe(true);
    // #9906: the banners and panels are the declared chrome items, rendered inside the region.
    expect(decl !== '').toBe(true);
    expect(decl.includes('<SettingsBar')).toBe(true);
    expect(decl.includes('<WebTasksPanel')).toBe(true);
    expect(/\{chromeItemsNode\}/.test(region)).toBe(true);
    expect(/<SessionChromeNotices\s+specs=\{chromeItems\}[\s\S]*?renderRegion=\{\(chromeItemsNode, \{ barHeight \}\) => \(\s*<ScrollView/.test(src)).toBe(true);
    // Every banner is declared there, none rendered outside the list.
    expect((src.match(/<SettingsBar\b/g) || []).length).toBe(1);
    expect((src.match(/<ServerErrorBanners\b/g) || []).length).toBe(1);
  });

  it('does NOT contain the composer or the content area', () => {
    for (const part of [region, decl]) {
      expect(part.includes('<InputBar')).toBe(false);
      expect(part.includes('<ChatView')).toBe(false);
      expect(part.includes('styles.splitContainer')).toBe(false);
    }
  });

  it('does NOT contain the pinned primary navigation (picker, overview, mode toggle)', () => {
    for (const part of [region, decl]) {
      expect(part.includes('styles.sessionPickerRow')).toBe(false);
      expect(part.includes('<SessionOverview')).toBe(false);
      expect(part.includes('terminal-mode-button')).toBe(false);
      expect(part.includes('accessibilityLabel="Files"')).toBe(false);
    }
  });

  it('caps the region only through the pure helper, as maxHeight', () => {
    expect(/chromeMaxHeight\(\{/.test(src)).toBe(true);
    // #9906: less the notices bar above it, so bar + region stay within the same cap.
    expect(/\{\s*maxHeight:\s*chromeRegionMaxHeight\(chromeCap, barHeight\)\s*\}/.test(region)).toBe(true);
    expect(/minHeight/.test(region)).toBe(false);
  });

  it('feeds the helper the measured root container height', () => {
    // Without the measurement the helper sees 0 and never caps the region.
    expect(/<View\s+style=\{styles\.container\}\s+onLayout=\{\(e\) => setContainerHeight\(e\.nativeEvent\.layout\.height\)\}/.test(src)).toBe(true);
    expect(/chromeMaxHeight\(\{\s*containerHeight,\s*keyboardHeight,\s*bottomPadding\s*\}\)/.test(src)).toBe(true);
  });

  // #9906 — source-shape test, by this file's convention (no RNTL for SessionScreen). The
  // order (folder trust before the error, notification and reconnect banners) and the
  // severities are the facts' and are unit-tested there with real inputs.
  it('builds the item list from the pure facts, in their order, with its own parts per id', () => {
    expect(/const chromeItems: ChromeItemSpec\[\] = buildChromeItems\(\s*sessionChromeItemFacts\(\{/.test(src)).toBe(true);
    expect(/\}\),\s*chromeParts,\s*\);\s*\/\/ End of the chrome item declarations/.test(src)).toBe(true);
    // The parts carry no severity or label of their own: those live only in the facts.
    expect(/^\s{6}(severity|label|kind):/m.test(decl)).toBe(false);
    expect(/reconnectText: reconnectBannerText,/.test(src)).toBe(true);
    expect(/queuedMessageCount,/.test(src.slice(src.indexOf('sessionChromeItemFacts({')))).toBe(true);
    expect(/permissionModeBadge: nonDefaultPermissionModeLabel\(availablePermissionModes, permissionMode\)/.test(src)).toBe(true);
  });

  // #9906 — source-shape, by this file's convention; the folding itself is tested on
  // SessionChromeNotices (components/__tests__/SessionNotices.test.tsx).
  it('folds the chrome on phone widths, per session, and while the overview is open', () => {
    const el = /<SessionChromeNotices\b([\s\S]*?)renderRegion=/.exec(src);
    expect(el !== null).toBe(true);
    const props = el ? el[1] : '';
    expect(/compact=\{narrow\}/.test(props)).toBe(true);
    expect(/overviewOpen=\{showSessionOverview\}/.test(props)).toBe(true);
    expect(/sessionId=\{activeSessionId\}/.test(props)).toBe(true);
  });

  it('keeps the folder-trust banner mounted for its dialog and counts the strip it reports', () => {
    const item = decl.slice(decl.indexOf("'folder-trust': {"), decl.indexOf("'cached-session': {"));
    expect(item.includes('<FolderTrustBanner')).toBe(true);
    expect(/keepMounted: !!activeSessionId/.test(item)).toBe(true);
    expect(/when: !!activeSessionId && folderTrustStripShown !== null/.test(item)).toBe(true);
    expect(/onStripChange=\{handleFolderTrustStrip\}/.test(item)).toBe(true);
  });

  it("sits right under the view-mode / selection row, whose padding takes the bar's hit slop", () => {
    expect(/modeToggle:\s*\{[^}]*padding: MODE_ROW_PADDING/.test(src)).toBe(true);
    expect(/selectionBar:\s*\{[^}]*padding: MODE_ROW_PADDING/.test(src)).toBe(true);
    // The selection-bar / view-mode ternary closes immediately before the notices element.
    const toggle = src.indexOf('style={styles.modeToggle}');
    const notices = src.indexOf('<SessionChromeNotices');
    expect(toggle !== -1 && notices > toggle).toBe(true);
    const between = src.slice(toggle, notices);
    expect(/<View\b|<ScrollView\b/.test(between.slice(between.lastIndexOf('</View>')))).toBe(false);
  });
});

