const { registerHooks } = require('node:module');
const fs = require('node:fs');
const { fileURLToPath } = require('node:url');
const ts = require('typescript');
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@diqier/stratagate' || specifier === '@diqier/stratagate/sqlite') {
      const file = specifier.endsWith('/sqlite') ? 'sqlite.ts' : 'index.ts';
      return { url: new URL(`../packages/core/src/${file}`, new URL(process.argv[3])).href, shortCircuit: true };
    }
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {
      const url = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (fs.existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith('file:') && url.endsWith('.ts')) return { format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText };
    return next(url, context);
  },
});
(async () => {
  const { StrataGateRuntime } = await import(process.argv[3]);
  const { DatabaseSync } = require('node:sqlite');
  let graphQueries = 0, calls = 0;
  const original = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function(sql) { if (/\bgraph_state\b/i.test(sql)) graphQueries++; return original.call(this, sql); };
  const value = new StrataGateRuntime({ database: process.argv[2], namespaceMode: 'project', namespacePrefix: 'dsh', globalNamespace: 'global', blockTurnSize: 1, blockDecayLambda: .3, ingestSubagents: false, maxOutputTokens: 2048 },
    { isReady: () => true, onAdaptersUpdated: () => () => {}, runDetached: async (_id, operation) => operation(),
      summarizer: async () => ({ l0Title: 'source', l0Tags: [], l1Summary: 'source', l2Keypoints: [], shouldExtract: false }),
      extractor: async () => ({ shouldExtract: false, reason: 'none', events: [] }),
      graphProjector: async () => { calls++; return { reason: 'none', nodes: [], edges: [] }; } });
  clearTimeout(value.backgroundWorkerTimer);
  value.scheduleBackgroundWorker = () => {};
  process.on('message', async ({ command }) => {
    try {
      if (command === 'poll') { graphQueries = 0; await value.runBackgroundWorker(); process.send({ graphQueries, calls }); }
      else if (command === 'close') { await value.close(); process.exit(0); }
    } catch (error) { process.send({ error: String(error), graphQueries, calls }); }
  });
  process.send({ ready: true });
})().catch(error => { process.stderr.write(String(error)); process.exit(1); });
