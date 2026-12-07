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
const MUST_BE_HINT = new Set(['components/InputBar.tsx', 'components/SessionPicker.tsx']);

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
  ts.forEachChild(node, (c) => {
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

export function auditSource(file: string, source: string): Finding[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const findings: Finding[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxElement(n)) {
      const tag = n.openingElement.tagName.getText();
      if (BUTTONS.has(tag) && glyphOnly(n)) {
        const attrs = n.openingElement.attributes;
        const names = attrs.properties.map((p) => (ts.isJsxAttribute(p) ? p.name.getText() : '...spread'));
        const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        const labelled = names.includes('accessibilityLabel') || names.includes('hint') || names.includes('...spread');
        if (!labelled) findings.push({ file, line, tag, why: 'icon-only with no accessibilityLabel or hint' });
        const rel = file.replace(/\\/g, '/');
        if (labelled && tag !== 'HintPressable' && [...MUST_BE_HINT].some((m) => rel.endsWith(m)) && !/lint-ignore-hint/.test(n.getFullText().split('\n')[0] + sf.text.slice(Math.max(0, n.getFullStart() - 120), n.getStart()))) {
          findings.push({ file, line, tag, why: `icon-only ${tag} should be a HintPressable` });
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

  it('scans a non-trivial number of source files', () => {
    expect(walk(SRC).length).toBeGreaterThan(30);
  });

  it('every icon-only button in the app has a label or hint, and input-bar/tab buttons are HintPressables', () => {
    const findings = walk(SRC).flatMap((f) => auditSource(path.relative(SRC, f), fs.readFileSync(f, 'utf8')));
    expect(findings.map((f) => `${f.file}:${f.line} <${f.tag}> ${f.why}`)).toEqual([]);
  });
});
