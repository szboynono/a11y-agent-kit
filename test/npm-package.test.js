import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

const execute = promisify(exec);
const root = path.resolve(import.meta.dirname, '..');
const skillPath = 'skills/a11y-audit/SKILL.md';

// npm's file list handles archive paths. Read the contents of the short, regular
// files below from their tar records using Node's built-in gzip support.
function readPackedFile(tar, relative) {
  const blockSize = 512;
  for (let offset = 0; offset + blockSize <= tar.length && tar[offset] !== 0;) {
    const name = tar.toString('utf8', offset, offset + 100).split('\0', 1)[0];
    const size = Number.parseInt(tar.toString('ascii', offset + 124, offset + 136), 8);
    const start = offset + blockSize;
    assert.ok(Number.isSafeInteger(size) && size >= 0 && start + size <= tar.length, `Invalid tar entry: ${name}`);
    const type = tar.toString('ascii', offset + 156, offset + 157);
    if (name === `package/${relative}` && (type === '0' || type === '\0') && tar[offset + 345] === 0) {
      return tar.subarray(start, start + size);
    }
    offset = start + Math.ceil(size / blockSize) * blockSize;
  }
  assert.fail(`Missing regular file in npm tarball: ${relative}`);
}

test('npm tarball includes the audit skill, public entry points, and MCP migration guidance', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'a11y-npm-pack-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { stdout } = await execute('npm pack --offline --ignore-scripts --json --no-update-notifier', {
    cwd: root,
    env: { ...process.env, npm_config_pack_destination: directory },
  });
  const [{ filename, files }] = JSON.parse(stdout);
  const tar = gunzipSync(await readFile(path.join(directory, filename)));
  const packedPaths = new Set(files.map(file => file.path));
  const assertPacked = (target, source) => {
    assert.ok(packedPaths.has(target), `${source} points to ${target}, which is missing from the npm tarball`);
  };

  const skill = readPackedFile(tar, skillPath);
  assert.ok(skill.length <= 8000, `${skillPath} is ${skill.length} bytes in the npm tarball (limit: 8000)`);
  for (const [, target] of skill.toString('utf8').matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
    if (/^(?:\/|[a-z][a-z\d+.-]*:)/i.test(target)) continue;
    assertPacked(path.posix.join(path.posix.dirname(skillPath), target), skillPath);
  }

  const metadata = JSON.parse(readPackedFile(tar, 'package.json'));
  for (const name of ['a11y-agent-kit', 'a11y-fix-loop']) {
    const target = metadata.bin?.[name];
    assert.equal(typeof target, 'string', `Missing bin in packed package.json: ${name}`);
    assertPacked(path.posix.normalize(target), `bin ${name}`);
  }
  for (const file of ['src/scan.js', 'src/help.js']) assertPacked(file, 'the scan command');
  for (const word of ['accessibility', 'a11y', 'wcag', 'axe', 'playwright', 'mcp', 'audit']) {
    assert.ok(metadata.keywords?.includes(word), `Packed package.json keywords must include ${word}`);
  }
  assert.ok(typeof metadata.author === 'string' && metadata.author.trim(), 'Packed package.json needs an author');
  for (const name of ['.', './schema', './server']) {
    const target = metadata.exports?.[name];
    assert.ok(typeof target === 'string' && target.startsWith('./'), `Missing relative export in packed package.json: ${name}`);
    assertPacked(path.posix.normalize(target), `export ${name}`);
  }

  const readme = readPackedFile(tar, 'README.md').toString('utf8');
  const note = readme.split(/^## /m).find(section => /`serve\(\{\s*legacyTools:\s*true\s*\}\)`/.test(section));
  assert.ok(note, 'Packed README.md must document the SDK serve({ legacyTools: true }) migration');
  const migrationPath = 'examples/byoa-audit.md';
  assert.ok(note.includes(`](${migrationPath}#mcp-connection)`), `Packed README.md must link to ${migrationPath}#mcp-connection in the compatibility note`);
  const migration = readPackedFile(tar, migrationPath).toString('utf8');
  assert.match(migration, /^(?:#{1,6} MCP connection|<a (?:name|id)="mcp-connection"><\/a>)[ \t]*\r?$/mi,
    `${migrationPath} must provide the mcp-connection anchor linked from the packed README.md`);
});
