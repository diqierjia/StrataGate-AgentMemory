import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []);
}
function parse(path: string) { return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true); }
function walk(node: ts.Node, visit: (node: ts.Node) => void): void { visit(node); ts.forEachChild(node, child => walk(child, visit)); }

describe('runtime scalability guardrails', () => {
  it('does not pass unbounded spreads to Math extrema', () => {
    const violations: string[] = [];
    for (const file of sources(resolve('src'))) {
      const source = parse(file);
      walk(source, node => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText(source) === 'Math' && ['max', 'min'].includes(node.expression.name.text) && node.arguments.some(ts.isSpreadElement)) violations.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      });
    }
    expect(violations).toEqual([]);
  });
  it('keeps bounded runtime and route reads off snapshot and full-load paths', () => {
    const targets: Record<string, string[]> = {
      'src/runtime.ts': ['syncConfiguredSettings', 'applyBlockDecayLambda', 'applyEventDecayLambda', 'applyBlockTurnSize', 'adminAgentMemories', 'adminDuplicateRepairPairs', 'automaticDreamingNamespaces', 'buildMemoryDirectory', 'blockPage'],
      'src/web/routes.ts': ['handleDuplicates', 'handleJobDismiss'],
    };
    const violations: string[] = [];
    for (const [file, names] of Object.entries(targets)) {
      const source = parse(resolve(file)); const found = new Set<string>();
      walk(source, node => {
        if (!(ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) || !node.name || !node.body) return;
        const name = node.name.getText(source); if (!names.includes(name)) return; found.add(name);
        walk(node.body, child => {
          if (!ts.isCallExpression(child)) return;
          const call = child.expression.getText(source);
          if (/(?:^|\.)(?:adminSnapshot|adminSnapshotEntries|requiredSnapshot|load)$/.test(call) || (name === 'buildMemoryDirectory' && call === 'StrataGate.openWithStorage') || (name === 'blockPage' && /(?:^|\.)exportSnapshot$/.test(call))) violations.push(`${file}:${name}: ${call}`);
        });
      });
      expect([...found].sort()).toEqual([...names].sort());
    }
    expect(violations).toEqual([]);
  });
});
