/**
 * #9596 — audit: every icon-only Pressable / TouchableOpacity must carry an
 * accessibilityLabel (or an explicit `hint`), otherwise long-press has nothing
 * to show and screen readers announce nothing. In the input bar and session
 * header surfaces they must also be a HintPressable.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.resolve(__dirname, '../..');
const BUTTONS = new Set(['TouchableOpacity', 'Pressable', 'HintPressable']);
const MUST_BE_HINT = new Set([
  'components/HeaderDisconnectButton.tsx',
  'components/InputBar.tsx',
  'components/SessionPicker.tsx',
  'components/SessionTabActions.tsx',
  'components/SessionViewActions.tsx',
  'screens/SessionScreen.tsx',
]);

interface Finding { file: string; line: number; tag: string; why: string }

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__tests__' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith('.tsx')) out.push(p);
  }
  return out;
}

const hasLetters = (s: string) => /[A-Za-z]/.test(s);

/** Collects what a button visibly shows: icon components and static/dynamic text. */
function inspectChildren(node: ts.Node, acc: { icon: boolean; text: boolean }): void {
  // #9603 — for a JSX element visit only its children, never its opening tag: a
  // nested `<Text style={s}>` attribute expression is not visible text.
  const each = (cb: (c: ts.Node) => void) => (ts.isJsxElement(node) ? node.children.forEach(cb) : ts.forEachChild(node, cb));
  each((c) => {
    if (ts.isJsxText(c)) { if (hasLetters(c.text)) acc.text = true; return; }
    if (ts.isJsxExpression(c)) {
      const e = c.expression;
      if (!e) return;
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) { if (hasLetters(e.text)) acc.text = true; return; }
      // A conditional/logical/identifier child can render JSX or text; recurse into JSX
      // inside it, and treat bare non-JSX expressions inside <Text> as text.
      const before = { ...acc };
      inspectChildren(c, acc);
      const sawJsx = acc.icon !== before.icon || acc.text !== before.text;
      if (!sawJsx && !containsJsx(e) && !/^(Icon|null|false|undefined)$/.test(e.getText())) acc.text = acc.text || insideText(c);
      return;
    }
    if (ts.isJsxSelfClosingElement(c) || ts.isJsxElement(c)) {
      const open = ts.isJsxElement(c) ? c.openingElement : c;
      const name = open.tagName.getText();
      if (name === 'Icon') { acc.icon = true; return; }
      if (BUTTONS.has(name)) return; // a nested button is audited on its own
      if (ts.isJsxElement(c)) inspectChildren(c, acc);
      return;
    }
    inspectChildren(c, acc);
  });
}
function containsJsx(n: ts.Node): boolean {
  let f = false;
  const v = (x: ts.Node) => { if (ts.isJsxElement(x) || ts.isJsxSelfClosingElement(x) || ts.isJsxFragment(x)) f = true; else ts.forEachChild(x, v); };
  v(n); return f;
}
function insideText(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isJsxElement(p)) return p.openingElement.tagName.getText() === 'Text';
  }
  return false;
}

function glyphOnly(el: ts.JsxElement): boolean {
  // `<Text>{'☰'}</Text>` style: static non-letter glyphs, no Icon.
  const acc = { icon: false, text: false };
  inspectChildren(el, acc);
  if (acc.text) return false;
  if (acc.icon) return true;
  const raw = el.children.map((c) => c.getText()).join('');
  return /\{'[^A-Za-z]+'\}|\{`[^A-Za-z$]+`\}/.test(raw) || /\{ICON_[A-Z_]+\}|\{enterToSend \? ICON_/.test(raw);
}

/**
 * #9603 — the escape hatch. It waives only the "should be a HintPressable"
 * rule (never the missing-label finding). An element is exempt only when a
 * `lint-ignore-hint: <reason>` comment is tied to *that element*: either a
 * leading `//` / block comment on the element itself, or the immediately
 * preceding JSX child that is solely `{/* lint-ignore-hint: <reason> *\/}`.
 * A non-empty reason is required. A comment on a neighbouring element or a
 * loose nearby mention does not count.
 */
const ESCAPE_RE = /^lint-ignore-hint:\s*(\S[\s\S]*)$/;
function commentBody(raw: string): string {
  return raw.replace(/^\/\*+|\*+\/$/g, '').replace(/^\/\//, '').trim();
}
function hasEscape(sf: ts.SourceFile, n: ts.JsxElement | ts.JsxSelfClosingElement): boolean {
  const isEscape = (raw: string) => ESCAPE_RE.test(commentBody(raw));
  const ranges = ts.getLeadingCommentRanges(sf.text, n.getFullStart()) ?? [];
  if (ranges.some((r) => isEscape(sf.text.slice(r.pos, r.end)))) return true;
  const parent = n.parent;
  if (ts.isJsxElement(parent) || ts.isJsxFragment(parent)) {
    const kids = parent.children;
    let i = kids.indexOf(n as ts.JsxChild) - 1;
    while (i >= 0 && ts.isJsxText(kids[i]) && !kids[i].getText().trim()) i--;
    const prev = kids[i];
    if (prev && ts.isJsxExpression(prev) && !prev.expression) {
      // `{/* ... */}` parses as an expression-less JsxExpression holding only the comment.
      const inner = prev.getText().replace(/^\{|\}$/g, '').trim();
      return /^\/\*[\s\S]*\*\/$/.test(inner) && isEscape(inner);
    }
  }
  return false;
}

/**
 * Self-closing buttons have no children, so they can only be "icon-only" in the
 * sense that nothing visible labels them. Treat one as unlabelled when it has no
 * `children` attribute (a render-prop / explicit children could draw text) and
 * no label/hint/title prop. A spread never counts as a label.
 */
const LABEL_PROPS = ['accessibilityLabel', 'hint', 'title'];

export function auditSource(file: string, source: string): Finding[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const findings: Finding[] = [];
  const rel = file.replace(/\\/g, '/');
  const onHintSurface = [...MUST_BE_HINT].some((m) => rel.endsWith(m));
  const visit = (n: ts.Node) => {
    const isFull = ts.isJsxElement(n);
    if (isFull || ts.isJsxSelfClosingElement(n)) {
      const open = isFull ? n.openingElement : n;
      const tag = open.tagName.getText();
      const names = open.attributes.properties.map((p) => (ts.isJsxAttribute(p) ? p.name.getText() : '...spread'));
      const labelled = LABEL_PROPS.some((l) => names.includes(l));
      const iconOnly = isFull ? glyphOnly(n) : !names.includes('children') && !labelled;
      if (BUTTONS.has(tag) && iconOnly) {
        const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        if (!labelled) findings.push({ file, line, tag, why: 'icon-only with no accessibilityLabel or hint' });
        else if (tag !== 'HintPressable' && onHintSurface && !hasEscape(sf, n)) {
          findings.push({ file, line, tag, why: `icon-only ${tag} should be a HintPressable` });
        }
      }
    }
    // #9605 — a hint rendered by the root HintHost sits under RN Modal content.
    if (isFull ? n.openingElement.tagName.getText() === 'HintPressable' : ts.isJsxSelfClosingElement(n) && n.tagName.getText() === 'HintPressable') {
      for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
        if (ts.isJsxElement(p) && p.openingElement.tagName.getText() === 'Modal') {
          const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
          findings.push({ file, line, tag: 'HintPressable', why: 'HintPressable inside <Modal> shows its hint under the modal; use <HintModal>' });
          break;
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return findings;
}

describe('icon-only button hint audit (#9596)', () => {
  it('the auditor flags an icon-only button with neither label nor hint (self-test)', () => {
    const bad = `import {TouchableOpacity} from 'react-native';
      export const A = () => <TouchableOpacity onPress={f}><Icon name="x" /></TouchableOpacity>;`;
    expect(auditSource('x.tsx', bad)).toHaveLength(1);
    const glyph = `export const A = () => <TouchableOpacity onPress={f}><Text>{'☰'}</Text></TouchableOpacity>;`;
    expect(auditSource('x.tsx', glyph)).toHaveLength(1);
    const ok = `export const A = () => <TouchableOpacity accessibilityLabel="Go"><Icon name="x" /></TouchableOpacity>;`;
    expect(auditSource('x.tsx', ok)).toHaveLength(0);
    const text = `export const A = () => <TouchableOpacity><Icon name="x" /><Text>Save</Text></TouchableOpacity>;`;
    expect(auditSource('x.tsx', text)).toHaveLength(0);
    const hinted = `export const A = () => <HintPressable hint="Go"><Icon name="x" /></HintPressable>;`;
    expect(auditSource('x.tsx', hinted)).toHaveLength(0);
  });

  it('flags a non-HintPressable icon-only button on hint surfaces (self-test)', () => {
    const src = `export const A = () => <TouchableOpacity accessibilityLabel="Go"><Icon name="x" /></TouchableOpacity>;`;
    expect(auditSource('components/InputBar.tsx', src)).toHaveLength(1);
  });

  it('flags a self-closing unlabelled button, not a labelled or children-prop one (self-test, #9603)', () => {
    expect(auditSource('x.tsx', `export const A = () => <Pressable onPress={f} />;`)).toHaveLength(1);
    expect(auditSource('x.tsx', `export const A = () => <HintPressable onPress={f} />;`)).toHaveLength(1);
    expect(auditSource('x.tsx', `export const A = () => <Pressable accessibilityLabel="Close" onPress={f} />;`)).toHaveLength(0);
    expect(auditSource('x.tsx', `export const A = () => <Pressable children={render()} onPress={f} />;`)).toHaveLength(0);
  });

  it('does not treat a JSX spread as a label (self-test, #9603)', () => {
    const full = `export const A = (p) => <TouchableOpacity {...p}><Icon name="x" /></TouchableOpacity>;`;
    expect(auditSource('x.tsx', full)).toHaveLength(1);
    const selfClosing = `export const A = (p) => <Pressable {...p} />;`;
    expect(auditSource('x.tsx', selfClosing)).toHaveLength(1);
  });

  it('accepts an element-tied lint-ignore-hint escape only (self-test, #9603)', () => {
    const F = 'components/InputBar.tsx';
    const ok = `<TouchableOpacity accessibilityLabel="Go" onPress={f}><Icon name="x" /></TouchableOpacity>`;
    const jsxComment = `export const A = () => (<View>
      {/* lint-ignore-hint: label comes from the parent a11y group */}
      ${ok}
    </View>);`;
    expect(auditSource(F, jsxComment)).toHaveLength(0);
    const lineComment = `export const A = () => (
      // lint-ignore-hint: decorative, parent is the control
      ${ok}
    );`;
    expect(auditSource(F, lineComment)).toHaveLength(0);
    // The escape belongs to the first button; the second, unescaped one is still flagged.
    const neighbour = `export const A = () => (<View>
      {/* lint-ignore-hint: only for the first button */}
      ${ok}
      ${ok}
    </View>);`;
    expect(auditSource(F, neighbour)).toHaveLength(1);
    // A loose mention near the element (the old 120-char window) no longer counts.
    const loose = `// lint-ignore-hint: stray
      const x = 1;
      export const A = () => ${ok};`;
    expect(auditSource(F, loose)).toHaveLength(1);
    // A reason is required.
    const noReason = `export const A = () => (<View>
      {/* lint-ignore-hint: */}
      ${ok}
    </View>);`;
    expect(auditSource(F, noReason)).toHaveLength(1);
    // The escape never waives the missing-label finding.
    const unlabelled = `export const A = () => (<View>
      {/* lint-ignore-hint: not a label waiver */}
      <TouchableOpacity onPress={f}><Icon name="x" /></TouchableOpacity>
    </View>);`;
    expect(auditSource(F, unlabelled).map((f) => f.why)).toEqual(['icon-only with no accessibilityLabel or hint']);
  });

  it('mutation proof: reverting a HintPressable conversion is caught (#9603)', () => {
    // #9908 moved the tab-strip New shell button out of SessionScreen.
    const file = 'components/SessionTabActions.tsx';
    const original = fs.readFileSync(path.join(SRC, file), 'utf8');
    expect(auditSource(file, original)).toEqual([]);
    const open = /<HintPressable(\s+testID="new-shell-button")/;
    const close = /(\{'>_'\}<\/Text>\s*)<\/HintPressable>/;
    expect(open.test(original)).toBe(true);
    expect(close.test(original)).toBe(true);
    const mutated = original.replace(open, '<TouchableOpacity$1').replace(close, '$1</TouchableOpacity>');
    expect(mutated).not.toBe(original); // the revert must really have happened
    const findings = auditSource(file, mutated);
    const expectedLine = original.slice(0, original.search(open)).split('\n').length;
    expect(findings.map((f) => `${f.line} ${f.tag}`)).toEqual([`${expectedLine} TouchableOpacity`]);
  });

  it('flags a HintPressable lexically inside a Modal, not inside a HintModal (self-test, #9605)', () => {
    const inModal = `export const A = () => (<Modal visible><View><HintPressable accessibilityLabel="Go"><Icon name="x" /></HintPressable></View></Modal>);`;
    const f = auditSource('x.tsx', inModal);
    expect(f).toHaveLength(1);
    expect(f[0].why).toMatch(/HintModal/);
    const inHintModal = inModal.replace(/Modal/g, 'HintModal');
    expect(auditSource('x.tsx', inHintModal)).toHaveLength(0);
    const outside = `export const A = () => (<View><HintPressable accessibilityLabel="Go"><Text>Go</Text></HintPressable></View>);`;
    expect(auditSource('x.tsx', outside)).toHaveLength(0);
  });

  it('scans a non-trivial number of source files', () => {
    expect(walk(SRC).length).toBeGreaterThan(30);
  });

  it('every icon-only button in the app has a label or hint, and input-bar/tab buttons are HintPressables', () => {
    const findings = walk(SRC).flatMap((f) => auditSource(path.relative(SRC, f), fs.readFileSync(f, 'utf8')));
    expect(findings.map((f) => `${f.file}:${f.line} <${f.tag}> ${f.why}`)).toEqual([]);
  });
});
