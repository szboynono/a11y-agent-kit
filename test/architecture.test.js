import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');

// Match the source tree's ESM conventions: line-start imports and re-exports,
// plus import() with a plain quoted or no-substitution template specifier.
// Only relative paths to .js and .mjs files under src create edges.
// This text scan can misread import-shaped comments or strings. Computed or
// escaped specifiers and nonstandard layout are outside its coverage.
const staticImport = /^[ \t]*(?:(?:import|export)\s+(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+)\s+from\s+|import\s*)(['"])(\.[^'"\r\n\\]+)\1/gm;
const dynamicImport = /(?<![\w$.])import\s*\(\s*(['"`])(\.[^'"`\r\n\\]+)\1\s*(?=[,)])/g;

function findCycle(graph) {
  const visited = new Set();
  const active = new Set();
  function visit(file) {
    if (active.has(file)) {
      const chain = [...active];
      return [...chain.slice(chain.indexOf(file)), file];
    }
    if (visited.has(file)) return;
    active.add(file);
    for (const dependency of graph.get(file)) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    active.delete(file);
    visited.add(file);
  }
  for (const file of graph.keys()) {
    const cycle = visit(file);
    if (cycle) return cycle;
  }
}

test('internal source ESM imports are acyclic', async () => {
  const entries = await readdir(path.join(root, 'src'), { recursive: true, withFileTypes: true });
  const files = new Set(entries.filter(entry => entry.isFile() && /\.m?js$/.test(entry.name))
    .map(entry => path.join(entry.parentPath, entry.name)).sort());
  const graph = new Map(await Promise.all([...files].map(async file => {
    const source = await readFile(file, 'utf8');
    const matches = [...source.matchAll(staticImport), ...source.matchAll(dynamicImport)];
    const dependencies = matches
      .filter(([, quote, specifier]) => quote !== '`' || !specifier.includes('${'))
      .map(([, , specifier]) => path.resolve(path.dirname(file), specifier))
      .filter(dependency => files.has(dependency));
    return [file, dependencies];
  })));

  const cycle = findCycle(graph);
  assert.ok(!cycle, cycle && `Internal ESM cycle: ${cycle.map(file => path.relative(root, file)).join(' -> ')}`);
});

test('CLI usage validation and report generation do not load the MCP server', async t => {
  const cli = path.join(root, 'src', 'cli.js');
  const server = path.join(root, 'src', 'server.js');
  const serverUrls = [pathToFileURL(server).href, pathToFileURL(await realpath(server)).href];
  const moduleUrl = source => `data:text/javascript,${encodeURIComponent(source)}`;
  const loader = moduleUrl(`
    export function load(url, context, nextLoad) {
      if (${JSON.stringify(serverUrls)}.includes(url)) throw new Error('Unexpected MCP server load');
      return nextLoad(url, context);
    }
  `);
  const preload = moduleUrl(`
    import { register } from 'node:module';
    register(${JSON.stringify(loader)});
  `);

  function runCli(args, expectedStatus) {
    const result = spawnSync(process.execPath, ['--import', preload, cli, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    assert.equal(result.status, expectedStatus, result.stdout);
    return JSON.parse(result.stdout);
  }

  assert.equal(runCli(['serve', '--unexpected'], 1).errors[0].code, 'USAGE');
  const none = spawnSync(process.execPath, ['--import', preload, cli], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /^Usage: a11y-agent-kit <command>/);

  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'a11y-cli-architecture-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = path.join(directory, 'report.json');
  const output = path.join(directory, 'report.html');
  await writeFile(report, JSON.stringify({ kind: 'audit-proposal', findings: [] }));
  const result = runCli(['audit-report', report, '--out', output], 0);
  assert.equal(result.kind, 'audit-report-html');
  assert.match(await readFile(output, 'utf8'), /<h1>Accessibility audit report<\/h1>/);
});
