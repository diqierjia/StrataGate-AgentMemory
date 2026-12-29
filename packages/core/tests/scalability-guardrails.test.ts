import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { StrataGate } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite.js';

function files(dir: string): string[] { return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []); }
function walk(node: ts.Node, fn: (node: ts.Node) => void): void { fn(node); ts.forEachChild(node, child => walk(child, fn)); }
const root = resolve(import.meta.dirname, '../../..');

describe('scalability guardrails', () => {
  it('keeps all 19 SQLite query plans indexed and avoids temporary sorts', async () => {
    const storage = new SqliteStorage({ filename: ':memory:' });
    const memory = await StrataGate.openWithStorage({
      storage, namespace: 'ns', blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'title', l0Tags: ['tag'], l1Summary: 'summary', l2Keypoints: ['pt'], shouldExtract: true }),
      extractor: async ({ target }) => ({
        shouldExtract: true, reason: 'seed',
        events: [{ title: 'fact', summary: 'detail', sourceBlockId: target.id, sourceMessageIds: [target.l5Raw[0]!.id], extractorVersion: 2 }],
      }),
    });
    try {
      await memory.appendTurn({ user: 'source', assistant: 'answer' });
      const ev = memory.listEvents()[0]!;
      const agent = await memory.recordAgentEvent({ content: 'agent memory detail', category: 'preference', threadId: 'thr-1' });
      storage.setEventVector('ns', ev.id, 'model', 2, new Float32Array([1, 0]));
      if (agent.eventId) storage.setEventVector('ns', agent.eventId, 'model', 2, new Float32Array([0, 1]));
      const db = (storage as unknown as { database: DatabaseSync }).database;
      db.prepare("INSERT OR IGNORE INTO memory_topics (namespace, id, position, payload_json, updated_at) VALUES ('ns', 't1', 0, '{}', '2026-01-01T00:00:00.000Z')").run();
      db.prepare("INSERT OR IGNORE INTO memory_topic_jobs (namespace, id, position, status, lease_until, payload_json, updated_at) VALUES ('ns', 'tj1', 0, 'pending', NULL, '{}', '2026-01-01T00:00:00.000Z')").run();
      db.prepare("INSERT OR IGNORE INTO memory_topic_versions (namespace, kind, entry_key, version) VALUES ('ns', 'projected', ?, 'v1')").run(ev.id);
      db.prepare("INSERT OR IGNORE INTO background_work_dirty (namespace, generation, rebuild_after) VALUES ('ns', 'g1', 0)").run();
      const queries = JSON.parse(readFileSync(join(root, 'scripts/scalability-queries.json'), 'utf8')) as Array<{ name: string; sql: string; args: Array<string | number> }>;
      expect(queries).toHaveLength(19);
      for (const query of queries) {
        const rows = db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.args) as Array<{ detail: string }>;
        expect(rows.map(row => row.detail).join('\n'), query.name).not.toMatch(/\bSCAN\b|USE TEMP B-TREE/i);
      }
    } finally { await memory.close(); storage.close(); }
  });
  it('does not sweep orphan vectors on clean reopen', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stratagate-orphans-')); const filename = join(root, 'memory.db');
    try {
      const first = new SqliteStorage({ filename });
      const memory = await StrataGate.openWithStorage({ storage: first, namespace: 'ns', blockTurnSize: 1 });
      await memory.appendTurn({ user: 'source', assistant: 'answer' }, { deferDerivation: true });
      const block = memory.listBlocks()[0]!;
      const event = await memory.addEvent({ title: 'fact', summary: 'detail', sourceBlockId: block.id, sourceMessageIds: [block.l5Raw[0]!.id] });
      first.setEventVector('ns', event.id, 'model', 2, new Float32Array([1, 0]));
      await memory.close(); first.close();
      const clean = new SqliteStorage({ filename }); clean.close();
      const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
      try {
        const reopened = new SqliteStorage({ filename });
        const db = (reopened as unknown as { database: DatabaseSync }).database;
        expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'event_vectors_orphan_dirty'").all()).toEqual([]);
        expect(db.prepare('SELECT event_id FROM event_vectors').all()).toHaveLength(1);
        expect(prepare.mock.calls.some(([sql]) => /DELETE FROM event_vectors WHERE namespace/i.test(sql))).toBe(false);
        reopened.close();
      } finally { prepare.mockRestore(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('rejects unbounded extrema and splice argument spreads in core', () => {
    const bad: string[] = [];
    for (const file of files(join(root, 'packages/core/src'))) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      walk(source, node => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || !node.arguments.some(ts.isSpreadElement)) return;
        const property = node.expression.name.text; const receiver = node.expression.expression.getText(source);
        if ((receiver === 'Math' && ['max', 'min'].includes(property)) || (property === 'splice' && node.arguments[0]?.getText(source) === '0' && node.arguments.slice(2).some(ts.isSpreadElement))) bad.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      });
    }
    expect(bad).toEqual([]);
  });
  it('restores more than 130,000 messages without overflowing the call stack', () => {
    const memory = StrataGate.inMemory(); const snapshot = memory.exportSnapshot();
    snapshot.openTail = Array.from({ length: 130_001 }, (_, i) => ({ id: `message-${i}`, role: 'user' as const, content: '', createdAt: '2026-01-01T00:00:00.000Z' }));
    const internal = memory as unknown as { restoreSnapshot(value: typeof snapshot, committed: boolean, owned: boolean): void };
    expect(() => internal.restoreSnapshot(snapshot, false, true)).not.toThrow();
  });
  it('uses incremental commits for steady-state multi-block extraction', async () => {
    const storage = new SqliteStorage({ filename: ':memory:' });
    const memory = await StrataGate.openWithStorage({ storage, namespace: 'ns', blockTurnSize: 1,
      summarizer: async () => ({ l0Title: 'title', l0Tags: [], l1Summary: 'summary', l2Keypoints: [], shouldExtract: true }),
      extractor: async () => ({ shouldExtract: false, reason: 'done', events: [] }) });
    try {
      for (let i = 0; i < 3; i++) await memory.appendTurn({ user: `source ${i}`, assistant: 'answer' }, { deferDerivation: true });
      const commit = vi.spyOn(storage, 'commitRecords'); const changes = vi.spyOn(storage, 'saveChanges');
      const internal = memory as unknown as { blocks: Array<unknown>; processBlock(block: unknown, options: { retryFailed: boolean }): Promise<unknown> };
      for (const block of internal.blocks) await internal.processBlock(block, { retryFailed: false });
      expect(commit).toHaveBeenCalled(); expect(changes).not.toHaveBeenCalled();
      const db = (storage as unknown as { database: DatabaseSync }).database;
      expect(db.prepare('SELECT 1 FROM background_work_dirty WHERE namespace = ?').get('ns')).toBeUndefined();
    } finally { await memory.close(); storage.close(); }
  });
});
