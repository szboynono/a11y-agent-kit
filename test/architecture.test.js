import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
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

test('CLI usage validation does not load the MCP server', () => {
  const cli = path.join(root, 'src', 'cli.js');
  const server = new URL('./server.js', pathToFileURL(cli)).href;
  const moduleUrl = source => `data:text/javascript,${encodeURIComponent(source)}`;
  const loader = moduleUrl(`
    export function load(url, context, nextLoad) {
      if (url === ${JSON.stringify(server)}) throw new Error('Unexpected MCP server load');
      return nextLoad(url, context);
    }
  `);
  const preload = moduleUrl(`
    import { register } from 'node:module';
    register(${JSON.stringify(loader)});
  `);

  for (const args of [[], ['serve', '--unexpected']]) {
    const result = spawnSync(process.execPath, ['--import', preload, cli, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).errors[0].code, 'USAGE');
  }
});
