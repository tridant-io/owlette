/** @jest-environment node */

/**
 * source guard: an on/off switch leads its row, right before what it names, and is
 * never pushed to the far side of its container (owner, 2026-11-28). it reads the jsx
 * of web/app and web/components: each switch, or the lone cell or wrapper holding it,
 * has to be the first child of the element that lays it out, and that element may not
 * spread its children with justify-between.
 * SwitchRow is the usual row; a list card or a compact toolbar toggle keeps the same
 * order by hand.
 */

import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import ts from 'typescript';

const webRoot = path.join(__dirname, '..', '..');
const roots = ['app', 'components'];

// the components that render a bare switch and nothing else, so their caller lays them out
const SWITCHES = new Set(['Switch', 'ImmediateSwitch', 'SwoopSwitch']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (name === 'node_modules' || name === '.next' || name === '__tests__') return [];
    if (statSync(full).isDirectory()) return sources(full);
    return name.endsWith('.tsx') ? [full] : [];
  });
}

/** a child the browser lays out: not whitespace, not a {/* comment *\/}. */
function laidOut(child: ts.JsxChild): boolean {
  if (ts.isJsxText(child)) return child.text.trim() !== '';
  if (ts.isJsxExpression(child)) return child.expression !== undefined;
  return true;
}

type Container = ts.JsxElement | ts.JsxFragment;

function classNameOf(container: Container): string {
  if (!ts.isJsxElement(container)) return '';
  const attr = container.openingElement.attributes.properties.find(
    (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === 'className',
  );
  return attr?.initializer?.getText() ?? '';
}

/**
 * the jsx element or fragment `node` sits in, climbing through {cond && …} and ( … ),
 * with the child of it on the way; none when a function's root is reached first,
 * since that component's caller lays it out.
 */
function containerOf(node: ts.Node): { child: ts.Node; parent: Container } | undefined {
  let child = node;
  let parent = node.parent;
  while (parent && !ts.isJsxElement(parent) && !ts.isJsxFragment(parent)) {
    if (ts.isFunctionLike(parent) || ts.isSourceFile(parent)) return undefined;
    child = parent;
    parent = parent.parent;
  }
  return parent ? { child, parent } : undefined;
}

/** each switch that does not lead its container, as `line: why`. */
function findings(text: string, fileName = 'scan.tsx'): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];

  const check = (node: ts.JsxSelfClosingElement | ts.JsxOpeningElement) => {
    const tag = node.tagName.getText();
    if (!SWITCHES.has(tag)) return;
    const self = ts.isJsxOpeningElement(node) ? node.parent : node;
    let at = containerOf(self);
    // a lone wrapper, such as a table cell or a tooltip trigger, is laid out by its own parent
    while (
      at &&
      ts.isJsxElement(at.parent) &&
      at.parent.openingElement.tagName.getText() !== 'SwitchRow' &&
      at.parent.children.filter(laidOut).length === 1
    ) {
      at = containerOf(at.parent);
    }
    if (!at) return;
    const line = source.getLineAndCharacterOfPosition(self.getStart()).line + 1;
    if (at.parent.children.find(laidOut) !== at.child) hits.push(`${line}: <${tag}> comes after something in its row`);
    if (/\bjustify-between\b/.test(classNameOf(at.parent))) {
      hits.push(`${line}: <${tag}>'s row spreads it away with justify-between`);
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) check(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

describe('every switch leads its row', () => {
  it('the scan catches what it should', () => {
    // a label before the switch, as the old toolbar toggles had it
    expect(findings('const a = <div><Label>x</Label><Switch /></div>;')).toHaveLength(1);
    // text before it
    expect(findings('const a = <span className="flex"><span>x</span><Switch checked /></span>;')).toHaveLength(1);
    // switch first, but pushed across the panel
    expect(
      findings('const a = <div className="flex items-center justify-between"><Switch /><p>x</p></div>;'),
    ).toHaveLength(1);
    // a conditional sibling ahead of it
    expect(findings('const a = <div>{n > 0 && <span>n</span>}<Switch /></div>;')).toHaveLength(1);
    // a wrapper of the switch counts too
    expect(findings('const a = <td><span>x</span><ImmediateSwitch id="a" /></td>;')).toHaveLength(1);
    // a lone cell or wrapper is placed by its own row: admin → swoop's old last column
    expect(
      findings(
        'const a = <TableRow><TableCell>x</TableCell><TableCell className="text-right"><SwoopSwitch siteId="a" siteName="x" /></TableCell></TableRow>;',
      ),
    ).toHaveLength(1);
    expect(
      findings('const a = <div className="flex justify-between"><Label>x</Label><span><Switch /></span></div>;'),
    ).toHaveLength(2);
    // a fragment's children are a row too
    expect(findings('const a = <><Label>x</Label><Switch /></>;')).toHaveLength(1);

    // the rows that are right
    expect(findings('const a = <SwitchRow id="a" label="x"><Switch id="a" /></SwitchRow>;')).toHaveLength(0);
    expect(findings('const a = <div className="flex gap-2">\n  {/* lead */}\n  <Switch />\n  <Label>x</Label>\n</div>;')).toHaveLength(0);
    expect(findings('const a = <div>{on && <Switch />}<Label>x</Label></div>;')).toHaveLength(0);
    expect(
      findings(
        'const a = <TableRow><TableCell><SwoopSwitch siteId="a" siteName="x" /></TableCell><TableCell>x</TableCell></TableRow>;',
      ),
    ).toHaveLength(0);
    // a component whose root is the switch
    expect(findings('function A() { return <Switch id="a" />; }')).toHaveLength(0);
    expect(findings('const A = () => (\n  <Switch id="a" />\n);')).toHaveLength(0);
  });

  it.each(roots)('web/%s has none out of place', (root) => {
    const hits = sources(path.join(webRoot, root)).flatMap((file) =>
      findings(readFileSync(file, 'utf8'), file).map((hit) => `${path.relative(webRoot, file)}:${hit}`),
    );
    expect(hits).toEqual([]);
  });
});
