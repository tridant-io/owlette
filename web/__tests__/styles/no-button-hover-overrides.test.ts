/** @jest-environment node */

/**
 * source guard: a button's hover comes from its variant in components/ui/button.tsx,
 * the .btn-sweep scrim plus the variant's text step, never from a per-instance
 * `hover:bg-*` on a call site: a Button's, or an element styled as one through
 * buttonVariants or the sweep. a flat fill under the sweep hides it, and call sites
 * that each picked their own fill are how button styling diverged.
 *
 * reads each usage's className as typescript sees it: the string pieces of the
 * expression, and of every same-file constant or function it names, so a class
 * moved into a helper is still read. comments are not code, so they may say it.
 */

import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import ts from 'typescript';

const webRoot = path.join(__dirname, '..', '..');
const roots = ['app', 'components'];

// the button primitives, and the wrappers that hand their className to one
const BUTTONS = new Set(['Button', 'IconButton', 'AdminButton', 'CompactButton', 'CopyButton']);
const VARIANTS = 'buttonVariants';
const HOVER_FILL = /(?:^|[\s:])hover:bg-/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (name === 'node_modules' || name.startsWith('.next')) return [];
    if (statSync(full).isDirectory()) return sources(full);
    return name.endsWith('.tsx') ? [full] : [];
  });
}

function findings(text: string, file = 'probe.tsx'): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  // every named constant and function in the file, at any depth: a className helper
  // may sit inside the component that uses it. a destructured name reads from the
  // whole value it came out of
  const declared = new Map<string, ts.Node[]>();
  const declare = (name: ts.BindingName, body: ts.Node) => {
    if (ts.isIdentifier(name)) declared.set(name.text, [...(declared.get(name.text) ?? []), body]);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) declare(element.name, body);
  };
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) declare(node.name, node.initializer);
    if (ts.isFunctionDeclaration(node) && node.name && node.body) declare(node.name, node.body);
    ts.forEachChild(node, collect);
  };
  collect(sf);

  // the class strings an expression can produce, following the names it uses.
  // buttonVariants reads as its own name and is not followed: its variants are
  // where a button's hover is set, and naming it styles the element as a button
  const strings = (root: ts.Node, seen: Set<string>): string[] => {
    const out: string[] = [];
    const walk = (node: ts.Node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
      else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push(node.text);
      else if (ts.isIdentifier(node) && node.text === VARIANTS) out.push(VARIANTS);
      else if (ts.isIdentifier(node) && declared.has(node.text) && !seen.has(node.text)) {
        seen.add(node.text);
        for (const body of declared.get(node.text)!) out.push(...strings(body, seen));
      }
      ts.forEachChild(node, walk);
    };
    walk(root);
    return out;
  };

  const className = (element: ts.JsxOpeningLikeElement) =>
    element.attributes.properties.find(
      (prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && prop.name.getText(sf) === 'className',
    )?.initializer;

  const tokens = (initializer: ts.Node | undefined) =>
    initializer ? strings(initializer, new Set()).flatMap((s) => s.split(/\s+/)) : [];

  const hits: string[] = [];
  const report = (element: ts.JsxOpeningLikeElement, tag: string, initializer: ts.Node | undefined) => {
    const fill = tokens(initializer).find((token) => HOVER_FILL.test(token));
    if (!fill) return;
    const line = sf.getLineAndCharacterOfPosition(element.getStart(sf)).line + 1;
    hits.push(`${file}:${line} <${tag}> ${fill}`);
  };

  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      if (BUTTONS.has(tag)) {
        report(node, tag, className(node));
        // asChild hands the button's classes to its child, which merges its own in
        const asChild = node.attributes.properties.some((prop) => ts.isJsxAttribute(prop) && prop.name.getText(sf) === 'asChild');
        if (asChild && ts.isJsxOpeningElement(node)) {
          for (const child of node.parent.children) {
            const element = ts.isJsxElement(child) ? child.openingElement : ts.isJsxSelfClosingElement(child) ? child : null;
            if (element) report(element, `${tag} asChild`, className(element));
          }
        }
      } else if (tokens(className(node)).some((token) => token === VARIANTS || token === 'btn-sweep')) {
        // a label, link or div styled as a button: by the variants, or with the sweep by hand
        report(node, tag, className(node));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe('no per-instance hover fill on a button', () => {
  it('the scan catches what it should', () => {
    const one = (code: string) => expect(findings(code)).toHaveLength(1);
    const none = (code: string) => expect(findings(code)).toHaveLength(0);
    one('<Button className="p-2 hover:bg-muted">x</Button>');
    one('<IconButton label="x" className="hover:bg-accent! cursor-pointer" />');
    one('<AdminButton adminVariant="outline" className={cn("a", on && "dark:hover:bg-accent-cyan/30!")} />');
    one('<Button className={`h-7 ${on ? "bg-accent hover:bg-accent" : ""}`} />');
    one('const ROW = "text-xs hover:bg-muted/50"; const C = () => <Button className={ROW} />;');
    one('function tone(on: boolean) { return on ? "a" : "hover:bg-accent/40"; } const C = () => <Button className={tone(true)} />;');
    one('const MAP = { a: "hover:bg-accent!" } as const; const C = () => <Button className={cn(MAP[v], className)} />;');
    one('const MAP = { a: { look: "hover:bg-accent!" } }; const C = () => { const { look } = MAP[v]; return <Button className={cn(look, className)} />; };');
    one('<Button asChild><a href="/x" className="hover:bg-muted">x</a></Button>');
    one('<label className={cn(buttonVariants({ variant: "outline", size: "sm" }), "hover:bg-accent-cyan/10")}>x</label>');
    one('const LOOK = buttonVariants({ variant: "outline" }); const C = () => <a href="/x" className={cn(LOOK, "hover:bg-muted")}>x</a>;');
    one('<div role="button" className="btn-sweep px-3 hover:bg-muted" />');
    none('const buttonVariants = cva("btn-sweep", { variants: { variant: { row: "hover:bg-muted" } } }); const C = () => <Comp className={cn(buttonVariants({ variant }))} />;');
    none('<Button className="text-muted-foreground hover:text-foreground">x</Button>');
    none('<div className="hover:bg-muted"><button className="hover:bg-accent" /></div>');
    none('<Button className={cn(/* hover:bg-muted */ "p-2")}>x</Button>');
    none('{/* a hover:bg-muted fill */}<Button className="p-2" />');
    none('<Button className="aria-pressed:bg-accent group-hover/row:opacity-100" />');
  });

  it.each(roots)('web/%s has none', (root) => {
    const hits = sources(path.join(webRoot, root)).flatMap((file) =>
      findings(readFileSync(file, 'utf8'), path.relative(webRoot, file).split(path.sep).join('/')),
    );
    expect(hits).toEqual([]);
  });
});
