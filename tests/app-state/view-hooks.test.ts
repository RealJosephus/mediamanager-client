import assert from 'node:assert/strict';
import { glob, readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

// A component that returns a loading view must run the same hooks once
// the library is ready. A return inside a nested handler belongs to that
// handler, even if it is declared before the component's first hook.
function hooksAfterReturn(file: string, code: string) {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const issues: string[] = [];
  const line = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
  function visit(node: ts.Node) {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
        && node.body && ts.isBlock(node.body)) {
      let earlier: ts.ReturnStatement | undefined;
      function check(statement: ts.Node) {
        if (ts.isFunctionLike(statement) || ts.isClassLike(statement)) return;
        if (ts.isReturnStatement(statement)) earlier ??= statement;
        if (earlier && ts.isCallExpression(statement)) {
          const call = statement.expression;
          const hook = ts.isIdentifier(call) ? call.text : ts.isPropertyAccessExpression(call)
            && ts.isIdentifier(call.expression) && call.expression.text === 'React' ? call.name.text : undefined;
          if (hook && /^use[A-Z0-9]/u.test(hook) && statement.getStart(tree) >= earlier.end) {
            issues.push(`${file}:${line(statement)} ${hook} follows a return on line ${line(earlier)}`);
          }
        }
        ts.forEachChild(statement, check);
      }
      for (const statement of node.body.statements) check(statement);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return issues;
}

test('loading and hidden views cannot skip hooks used by the ready view', async () => {
  const example = 'function Screen() {\n  if (!ready) return null;\n  useBackAction("detail", back);\n}';
  assert.deepEqual(hooksAfterReturn('Screen.tsx', example), ['Screen.tsx:3 useBackAction follows a return on line 2']);
  assert.deepEqual(hooksAfterReturn('Screen.tsx', 'const Screen = () => { const click = () => { return; }; React.useRef(click); return null; };'), []);
  const issues: string[] = [];
  for (const root of ['apps/web/src', 'apps/tv', 'packages/app-state/src']) {
    let files = 0;
    for await (const file of glob(root + '/**/*.{ts,tsx}', { exclude: ['**/node_modules/**', '**/.expo/**', '**/build/**'] })) {
      issues.push(...hooksAfterReturn(file, await readFile(file, 'utf8')));
      files++;
    }
    assert.ok(files > 0, 'No view sources found under ' + root);
  }
  assert.deepEqual(issues, []);
});
