import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runInit, parseInitArgs, mcpServerEntry, mcpSnippets, agentPrompt, installEnv, InitError, KIT_RELEASE, DEFAULT_URL, INSTALL_COMMAND, PLAYWRIGHT_VERSION } from '../src/init.js';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const cli = path.join(root, 'src/cli.js');
const ok = async () => ({ ok: true, version: '1.0.0', executablePath: '/opt/chromium' });
const missing = async () => ({ ok: false, missing: true, executablePath: '/opt/chromium', detail: "Executable doesn't exist" });
const quiet = { out: () => {} };

async function tempDir(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'a11y-init-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
const exists = file => fs.lstat(file).then(() => true, () => false);

test('init writes only projectRoot (real path) and the default URL, and leaves an existing manifest unchanged', async t => {
  const real = await fs.realpath(await tempDir(t));
  const linked = path.join(await tempDir(t), 'link');
  await fs.symlink(real, linked);
  const first = await runInit([], { cwd: linked, probe: ok, ...quiet });
  assert.equal(first.exitCode, 0);
  const file = path.join(real, 'evidence/audit-manifest.json');
  const written = await fs.readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(written), { projectRoot: real, url: DEFAULT_URL });
  assert.equal(first.manifest.state, 'created');

  const second = await runInit(['http://localhost:5173'], { cwd: real, probe: ok, ...quiet });
  assert.equal(second.manifest.state, 'kept');
  assert.equal(await fs.readFile(file, 'utf8'), written, 'existing manifest bytes are untouched');
  assert.ok(second.lines.some(line => line.includes('already exists, left unchanged')));
  assert.ok(second.lines.some(line => line.includes('rerun with --force')));
  assert.ok(second.lines.some(line => line.includes(`app at ${DEFAULT_URL}`)), 'the prompt keeps the manifest URL');

  const forced = await runInit(['http://localhost:5173', '--force'], { cwd: real, probe: ok, ...quiet });
  assert.equal(forced.manifest.state, 'replaced');
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { projectRoot: real, url: 'http://localhost:5173/' });
});

test('init --force replaces only a regular file and reports unwritable paths', async t => {
  const cwd = await tempDir(t);
  await fs.mkdir(path.join(cwd, 'evidence/audit-manifest.json'), { recursive: true });
  await assert.rejects(runInit(['--force'], { cwd, probe: ok, ...quiet }), error => error instanceof InitError && /not a regular file/.test(error.message));
  await fs.writeFile(path.join(cwd, 'blocker'), '');
  await assert.rejects(runInit(['--manifest', 'blocker/m.json'], { cwd, probe: ok, ...quiet }), error => error instanceof InitError && /Could not write/.test(error.message));
  await fs.writeFile(path.join(cwd, '.cursor'), 'not a directory');
  const blocked = await runInit(['--manifest', 'other.json', '--write'], { cwd, probe: ok, ...quiet });
  assert.deepEqual(blocked.snippets.map(snippet => snippet.state), ['created', 'failed', 'created']);
  assert.equal(blocked.exitCode, 1);
  assert.equal(await fs.readFile(path.join(cwd, '.cursor'), 'utf8'), 'not a directory');
});

test('init argument parsing rejects unknown, duplicate and unsafe input', () => {
  assert.equal(parseInitArgs([]).url, DEFAULT_URL);
  assert.equal(parseInitArgs(['https://staging.example.test']).url, 'https://staging.example.test/');
  for (const args of [['--bogus'], ['--force', '--force'], ['a', 'b'], ['ftp://host/'], ['not a url'], ['http://user:pw@host/'], ['--manifest'], ['--manifest', '--force']]) {
    assert.throws(() => parseInitArgs(args), InitError, JSON.stringify(args));
  }
});

test('MCP snippets: JSON for Claude Code and Cursor, TOML for Codex, all pinned to the release', async () => {
  const snippets = mcpSnippets();
  assert.deepEqual(snippets.map(snippet => [snippet.host, snippet.file.split(path.sep).join('/'), snippet.format]),
    [['Claude Code', '.mcp.json', 'json'], ['Cursor', '.cursor/mcp.json', 'json'], ['Codex', '.codex/config.toml', 'toml']]);
  const expected = { command: 'npx', args: ['-y', `a11y-agent-kit@${KIT_RELEASE}`, 'serve'] };
  for (const snippet of snippets.slice(0, 2)) {
    assert.equal(snippet.text, `${JSON.stringify({ mcpServers: { 'a11y-agent-kit': expected } }, null, 2)}\n`);
  }
  assert.equal(snippets[2].text, `[mcp_servers.a11y-agent-kit]\ncommand = "npx"\nargs = ["-y", "a11y-agent-kit@${KIT_RELEASE}", "serve"]\n`);
  assert.deepEqual(mcpServerEntry(), expected);
  assert.deepEqual(mcpServerEntry('9.8.7').args, ['-y', 'a11y-agent-kit@9.8.7', 'serve']);
  assert.match(mcpSnippets('9.8.7')[2].text, /a11y-agent-kit@9\.8\.7/);
  assert.equal(KIT_RELEASE, '0.3.1');
  const packageVersion = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version.split('.').map(Number);
  const release = KIT_RELEASE.split('.').map(Number);
  const order = release.map((part, i) => Math.sign(part - packageVersion[i])).find(sign => sign !== 0) ?? 0;
  assert.ok(order >= 0, 'snippets never pin a release older than package.json');
});

test('init prints snippets by default and --write only creates missing files', async t => {
  const cwd = await fs.realpath(await tempDir(t));
  const printed = await runInit([], { cwd, probe: ok, ...quiet });
  for (const file of ['.mcp.json', '.cursor/mcp.json', '.codex/config.toml']) assert.equal(await exists(path.join(cwd, file)), false, file);
  assert.equal(printed.snippets.filter(snippet => snippet.state === 'printed').length, 3);
  assert.ok(printed.lines.join('\n').includes('"a11y-agent-kit@0.3.1"'));

  const existing = '{"mcpServers":{"other":{"command":"x"}}}\n';
  await fs.writeFile(path.join(cwd, '.mcp.json'), existing);
  const written = await runInit(['--write'], { cwd, probe: ok, ...quiet });
  assert.equal(await fs.readFile(path.join(cwd, '.mcp.json'), 'utf8'), existing, 'existing config is never rewritten');
  assert.deepEqual(written.snippets.map(snippet => snippet.state), ['exists', 'created', 'created']);
  assert.ok(written.lines.some(line => line.includes('.mcp.json already exists, left unchanged. Add this entry')));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(cwd, '.cursor/mcp.json'), 'utf8')).mcpServers['a11y-agent-kit'].args.at(-1), 'serve');
  const again = await runInit(['--write'], { cwd, probe: ok, ...quiet });
  assert.deepEqual(again.snippets.map(snippet => snippet.state), ['exists', 'exists', 'exists']);
});

test('init --client selects hosts; with --write it merges the a11y-agent-kit entry into existing settings without touching other entries', async t => {
  assert.deepEqual(parseInitArgs(['--client', 'claude']).clients, ['claude']);
  assert.deepEqual(parseInitArgs(['--client', 'codex,cursor']).clients, ['codex', 'cursor']);
  assert.deepEqual(parseInitArgs(['--client', 'cursor', '--client', 'claude']).clients, ['cursor', 'claude']);
  assert.equal(parseInitArgs([]).clients, undefined);
  for (const args of [['--client'], ['--client', 'vscode'], ['--client', 'claude,claude'], ['--client', 'claude', '--client', 'claude'], ['--client', ''], ['--client', 'claude,']]) {
    assert.throws(() => parseInitArgs(args), InitError, JSON.stringify(args));
  }
  const cwd = await fs.realpath(await tempDir(t));
  const run = args => runInit(args, { cwd, probe: ok, ...quiet });
  const entry = mcpServerEntry();

  const printed = await run(['--client', 'cursor']);
  assert.deepEqual(printed.snippets.map(snippet => [snippet.host, snippet.state]), [['Cursor', 'printed']]);
  for (const file of ['.mcp.json', '.cursor/mcp.json', '.codex/config.toml']) assert.equal(await exists(path.join(cwd, file)), false, file);

  const created = await run(['--write', '--client', 'claude']);
  assert.deepEqual(created.snippets.map(snippet => [snippet.host, snippet.state]), [['Claude Code', 'created']]);
  assert.equal(await exists(path.join(cwd, '.cursor/mcp.json')), false);
  assert.equal(await exists(path.join(cwd, '.codex/config.toml')), false);

  // Merge into an existing JSON file: other servers and top-level keys stay, the file mode stays, a rerun changes nothing.
  const cursorFile = path.join(cwd, '.cursor/mcp.json');
  await fs.mkdir(path.dirname(cursorFile));
  const other = { mcpServers: { other: { command: 'x', args: ['y'] } }, inputs: [{ id: 'k' }] };
  await fs.writeFile(cursorFile, `${JSON.stringify(other, null, 4)}\n`, { mode: 0o640 });
  await fs.chmod(cursorFile, 0o640);
  const merged = await run(['--write', '--client', 'cursor']);
  assert.equal(merged.snippets[0].state, 'merged');
  assert.ok(merged.lines.some(line => line.includes('added the a11y-agent-kit entry to .cursor/mcp.json')));
  const after = await fs.readFile(cursorFile, 'utf8');
  assert.deepEqual(JSON.parse(after), { mcpServers: { other: other.mcpServers.other, 'a11y-agent-kit': entry }, inputs: other.inputs });
  assert.match(after, /^\{\n {4}"mcpServers"/, 'the existing indentation is kept');
  assert.equal((await fs.stat(cursorFile)).mode & 0o777, 0o640);
  assert.equal((await run(['--write', '--client', 'cursor'])).snippets[0].state, 'unchanged');
  assert.equal(await fs.readFile(cursorFile, 'utf8'), after);

  // A different a11y-agent-kit entry, unreadable JSON, a non-object mcpServers and a symlink are left alone.
  const claudeFile = path.join(cwd, '.mcp.json');
  for (const [text, state] of [
    [JSON.stringify({ mcpServers: { 'a11y-agent-kit': { command: 'npx', args: ['-y', 'a11y-agent-kit@0.1.2', 'serve', '--legacy-tools'] } } }), 'different'],
    ['{ "mcpServers": { // comment\n } }', 'unreadable'],
    [JSON.stringify({ mcpServers: [] }), 'unreadable'],
  ]) {
    await fs.writeFile(claudeFile, text);
    const result = await run(['--write', '--client', 'claude']);
    assert.equal(result.snippets[0].state, state, text);
    assert.equal(await fs.readFile(claudeFile, 'utf8'), text, text);
    assert.ok(result.lines.join('\n').includes('"a11y-agent-kit@'), 'the entry is printed to add by hand');
  }
  const target = path.join(cwd, 'target.json');
  await fs.writeFile(target, '{}');
  await fs.rm(claudeFile);
  await fs.symlink(target, claudeFile);
  assert.equal((await run(['--write', '--client', 'claude'])).snippets[0].state, 'unreadable');
  assert.equal(await fs.readFile(target, 'utf8'), '{}');

  // TOML: the table is appended after the existing content once; a file that already has the table is left alone.
  const codexFile = path.join(cwd, '.codex/config.toml');
  await fs.mkdir(path.dirname(codexFile));
  const toml = 'model = "o5"\n\n[mcp_servers.other]\ncommand = "x"';
  await fs.writeFile(codexFile, toml);
  assert.equal((await run(['--write', '--client', 'codex'])).snippets[0].state, 'merged');
  const appended = await fs.readFile(codexFile, 'utf8');
  assert.ok(appended.startsWith(`${toml}\n\n[mcp_servers.a11y-agent-kit]\n`), appended);
  assert.equal(appended.match(/\[mcp_servers\.a11y-agent-kit\]/g).length, 1);
  assert.equal((await run(['--write', '--client', 'codex'])).snippets[0].state, 'unchanged');
  await fs.writeFile(codexFile, '[mcp_servers."a11y-agent-kit"]\ncommand = "node"\nargs = ["old.js"]\n');
  assert.equal((await run(['--write', '--client', 'codex'])).snippets[0].state, 'different');
  assert.equal(await fs.readFile(codexFile, 'utf8'), '[mcp_servers."a11y-agent-kit"]\ncommand = "node"\nargs = ["old.js"]\n');
});

for (const kind of ['checkout', 'archive']) {
  test(`init emits and preserves ${kind} MCP entries for all three hosts`, async t => {
    const cwd = await fs.realpath(await tempDir(t));
    const name = process.platform === 'win32' ? "candidate's build" : `candidate's "build"\u007f`;
    const relative = path.join('local sources', kind === 'checkout' ? name : `${name}.tgz`);
    const source = path.join(cwd, relative);
    const cli = path.join(source, 'src', 'cli.js');
    if (kind === 'checkout') {
      await fs.mkdir(path.dirname(cli), { recursive: true });
      await fs.writeFile(cli, 'throw new Error("init must not execute this");\n');
    } else {
      await fs.mkdir(path.dirname(source));
      await fs.writeFile(source, 'path validation fixture');
    }
    const expected = kind === 'checkout'
      ? { command: 'node', args: [cli, 'serve'] }
      : { command: 'npm', args: ['exec', '--yes', '--bin-links', '--package', `file:${source}`, '--', 'a11y-agent-kit', 'serve'] };
    const args = ['--mcp-source', relative];
    const options = { cwd, probe: ok, ...quiet };

    const printed = await runInit(args, options);
    assert.equal(printed.exitCode, 0);
    for (const snippet of printed.snippets) {
      assert.equal(snippet.state, 'printed');
      assert.equal(await exists(path.join(cwd, snippet.file)), false);
      if (snippet.format === 'json') {
        assert.deepEqual(JSON.parse(snippet.text), { mcpServers: { 'a11y-agent-kit': expected } });
      } else {
        const [, command, tomlArgs] = snippet.text.match(/^\[mcp_servers\.a11y-agent-kit\]\ncommand = (.+)\nargs = (.+)\n$/);
        assert.deepEqual({ command: JSON.parse(command), args: JSON.parse(tomlArgs) }, expected);
        assert.ok(!snippet.text.includes('\u007f'), 'TOML basic strings must escape DEL');
      }
      assert.ok(printed.lines.includes(snippet.text.trimEnd().split('\n').map(line => `     ${line}`).join('\n')));
    }
    assert.ok(printed.lines.join('\n').includes(agentPrompt().split('\n')[1]));
    const manifestPath = path.join(cwd, 'evidence/audit-manifest.json');
    assert.deepEqual(JSON.parse(await fs.readFile(manifestPath, 'utf8')), { projectRoot: cwd, url: DEFAULT_URL });

    const written = await runInit(['--mcp-source', source, '--write'], options);
    for (const [index, snippet] of written.snippets.entries()) {
      assert.equal(snippet.state, 'created');
      assert.equal(await fs.readFile(path.join(cwd, snippet.file), 'utf8'), printed.snippets[index].text);
      await fs.appendFile(path.join(cwd, snippet.file), '\n');
    }
    const forced = await runInit([...args, '--write', '--force', 'http://localhost:5173/'], options);
    assert.equal(forced.manifest.state, 'replaced');
    for (const snippet of forced.snippets) {
      assert.equal(snippet.state, 'exists');
      assert.equal(await fs.readFile(path.join(cwd, snippet.file), 'utf8'), `${snippet.text}\n`);
      assert.ok(forced.lines.some(line => line.includes(`${snippet.file} already exists, left unchanged. Add this entry`)));
    }
  });
}

test('invalid --mcp-source paths fail before writing or probing Chromium', async t => {
  const cwd = await tempDir(t);
  await fs.mkdir(path.join(cwd, 'no-entry.tgz'));
  await fs.mkdir(path.join(cwd, 'entry-is-directory/src/cli.js'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'not-an-archive.txt'), '');
  const invalid = [
    [['--mcp-source'], /needs one file path/],
    [['--mcp-source', '--force'], /needs one file path/],
    [['--mcp-source', ' '], /needs one file path/],
    [['--mcp-source', '.', '--mcp-source', '.'], /Duplicate --mcp-source/],
    [['--mcp-source', 'missing.tgz'], /path does not exist/],
    [['--mcp-source', 'no-entry.tgz'], /cli\.js.*path does not exist/],
    [['--mcp-source', 'entry-is-directory'], /Expected a regular file.*cli\.js/],
    [['--mcp-source', 'not-an-archive.txt'], /regular \.tgz file/],
  ];
  if (process.platform !== 'win32') {
    await fs.writeFile(path.join(cwd, 'literal \\ backslash.tgz'), '');
    await fs.writeFile(path.join(cwd, 'candidate@name.test:git.tgz'), '');
    invalid.push(
      [['--mcp-source', 'literal \\ backslash.tgz'], /literal backslashes/],
      [['--mcp-source', 'candidate@name.test:git.tgz'], /archive path npm can resolve locally/],
    );
  }
  const files = await fs.readdir(cwd);
  const unexpected = () => assert.fail('Init must reject the source first.');
  for (const [args, message] of invalid) {
    await assert.rejects(runInit(['--write', '--install', ...args], { cwd, probe: unexpected, install: unexpected, out: unexpected }),
      error => error instanceof InitError && message.test(error.message));
    assert.deepEqual(await fs.readdir(cwd), files);
  }
});

test('init CLI reports an invalid source as one plain-text error line', async t => {
  const cwd = await tempDir(t);
  const bad = await execute(process.execPath, [cli, 'init', '--write', '--mcp-source', 'missing.tgz'], { cwd }).catch(error => error);
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^a11y-agent-kit init: Could not use --mcp-source path .*\n$/);
  assert.deepEqual(await fs.readdir(cwd), []);
});

test('Chromium: OK is reported, a missing build prints the exact install command, and --install is the only download path', async t => {
  const cwd = await tempDir(t);
  let installs = 0;
  const install = async () => { installs++; return { code: 0 }; };
  const good = await runInit([], { cwd, probe: ok, install, ...quiet });
  assert.ok(good.lines.includes('   OK: Chromium 1.0.0'));
  const absent = await runInit([], { cwd, probe: missing, install, ...quiet });
  assert.equal(absent.exitCode, 1);
  assert.equal(INSTALL_COMMAND, `npx -y playwright@${PLAYWRIGHT_VERSION} install chromium`);
  assert.equal(PLAYWRIGHT_VERSION, '1.64.1');
  assert.ok(absent.lines.includes(`     ${INSTALL_COMMAND}`));
  assert.equal(installs, 0, 'nothing is downloaded without --install');
  let probes = 0;
  const flaky = async () => (probes++ === 0 ? missing() : ok());
  const installed = await runInit(['--install'], { cwd, probe: flaky, install, ...quiet });
  assert.equal(installs, 1);
  assert.equal(installed.exitCode, 0);
  assert.ok(installed.lines.includes('   OK: Chromium 1.0.0'));
  const already = await runInit(['--install'], { cwd, probe: ok, install, ...quiet });
  assert.equal(installs, 1, '--install does not download when Chromium already starts');
  assert.equal(already.exitCode, 0);
  const env = installEnv({ PATH: '/bin', PLAYWRIGHT_DOWNLOAD_HOST: 'https://mirror.invalid', PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST: 'https://mirror.invalid',
    npm_config_playwright_download_host: 'https://mirror.invalid', npm_package_config_playwright_chromium_download_host: 'https://mirror.invalid', HTTPS_PROXY: 'http://proxy.invalid' });
  assert.deepEqual(env, { PATH: '/bin', HTTPS_PROXY: 'http://proxy.invalid' }, 'download host overrides are dropped');
});

test('init reports the browser it found, says Chrome or Edge needs no download, and honors --browser and A11Y_AGENT_KIT_BROWSER', async t => {
  const cwd = await tempDir(t);
  const found = present => async ({ choice }) => {
    const name = (choice === 'auto' ? ['chromium', 'chrome', 'msedge'] : [choice]).find(candidate => present.includes(candidate));
    const versions = { chromium: '156.0.8078.4', chrome: '159.0.8154.59', msedge: '158.0.1.2' };
    return name ? { ok: true, name, version: versions[name], explicit: choice !== 'auto' }
      : { ok: false, missing: true, explicit: choice !== 'auto', name: choice === 'auto' ? 'chromium' : choice, message: `${choice} is not installed (test probe).` };
  };
  let installs = 0;
  const install = async () => { installs++; return { code: 0 }; };
  const chrome = await runInit([], { cwd, env: {}, probe: found(['chrome']), install, ...quiet });
  assert.equal(chrome.exitCode, 0);
  assert.ok(chrome.lines.includes('   With Google Chrome or Microsoft Edge installed, no download is needed.'));
  assert.ok(chrome.lines.includes('   OK: Google Chrome 159.0.8154.59'));
  assert.ok(chrome.lines.some(line => /^ {3}Note: .*may differ slightly from the pinned Chromium/.test(line)));
  const edge = await runInit([], { cwd, env: {}, probe: found(['msedge']), install, ...quiet });
  assert.ok(edge.lines.includes('   OK: Microsoft Edge 158.0.1.2'));
  const none = await runInit([], { cwd, env: {}, probe: found([]), install, ...quiet });
  assert.equal(none.exitCode, 1);
  assert.ok(none.lines.includes('   Missing: Google Chrome and Microsoft Edge are not installed either. Install Chromium with:'));

  let asked;
  const spy = present => async options => { asked = options.choice; return found(present)(options); };
  await runInit([], { cwd, env: { A11Y_AGENT_KIT_BROWSER: 'msedge' }, probe: spy(['chromium', 'msedge']), install, ...quiet });
  assert.equal(asked, 'msedge');
  await runInit(['--browser', 'chrome'], { cwd, env: { A11Y_AGENT_KIT_BROWSER: 'msedge' }, probe: spy(['chrome']), install, ...quiet });
  assert.equal(asked, 'chrome', 'the flag wins over the environment');
  const absent = await runInit(['--browser', 'msedge', '--install'], { cwd, env: {}, probe: spy(['chromium']), install, ...quiet });
  assert.equal(absent.exitCode, 1); assert.equal(installs, 0, 'a missing Edge never triggers a Chromium download');
  assert.ok(absent.lines.includes('   msedge is not installed (test probe).'));
  assert.match(absent.lines.at(-1), /^Next: install Microsoft Edge first \(or choose another browser with --browser\), then /);
  await assert.rejects(runInit(['--browser', 'firefox'], { cwd, env: {}, probe: spy([]), ...quiet }), error => error instanceof InitError && /chromium\|chrome\|msedge/.test(error.message));
  await assert.rejects(runInit([], { cwd, env: { A11Y_AGENT_KIT_BROWSER: 'safari' }, probe: spy([]), ...quiet }), error => error instanceof InitError && /A11Y_AGENT_KIT_BROWSER/.test(error.message));
  const untouched = await tempDir(t);
  await assert.rejects(runInit([], { cwd: untouched, env: { A11Y_AGENT_KIT_BROWSER: 'safari' }, probe: spy([]), ...quiet }), InitError);
  assert.deepEqual(await fs.readdir(untouched), [], 'a bad browser choice is refused before anything is written');
  await assert.rejects(runInit(['--browser', 'chrome', '--browser', 'msedge'], { cwd, env: {}, probe: spy([]), ...quiet }), InitError);
});

test('init with a missing Chromium makes installing it the first next step', async t => {
  const cwd = await tempDir(t);
  const absent = await runInit([], { cwd, probe: missing, install: async () => ({ code: 0 }), ...quiet });
  const next = absent.lines.at(-1);
  assert.match(next, /^Next: install Chromium first/);
  assert.ok(next.includes(INSTALL_COMMAND) && next.includes('--install'), next);
  assert.ok(next.indexOf(INSTALL_COMMAND) < next.indexOf('start your app'), next);
  const broken = await runInit([], { cwd, probe: async () => ({ ok: false, missing: false, detail: 'crashed' }), install: async () => ({ code: 0 }), ...quiet });
  assert.match(broken.lines.at(-1), /^Next: fix the browser problem above first/);
  const ready = await runInit([], { cwd, probe: ok, ...quiet });
  assert.match(ready.lines.at(-1), /^Next: start your app at http:\/\/127\.0\.0\.1:3000\//);
});

test('init with a deployed site URL speaks of a site to test, not a local app', async t => {
  const remote = agentPrompt({ url: 'https://www.example.com/' });
  assert.equal(remote.split('\n').length, 3);
  assert.doesNotMatch(remote, /running app|my code/);
  assert.match(remote, /the site at https:\/\/www\.example\.com\//);
  assert.match(remote, /do not submit forms, sign in/);
  for (const term of FORBIDDEN) assert.ok(!remote.replace(/"[^"]+"/, '').toLowerCase().includes(term), term);
  for (const url of ['http://localhost:5173/', 'http://127.0.0.1:3000/', 'http://[::1]:8080/']) assert.match(agentPrompt({ url }), /my running app at/, url);
  const cwd = await tempDir(t);
  const result = await runInit(['https://www.example.com/'], { cwd, probe: ok, ...quiet });
  const next = result.lines.at(-1);
  assert.doesNotMatch(next, /start your app/);
  assert.match(next, /^Next: check that https:\/\/www\.example\.com\/ is reachable from this machine and that you are authorized to test it/);
  assert.match(next, /restart your agent/);
  const missingRemote = await runInit(['https://www.example.com/', '--force'], { cwd, probe: missing, install: async () => ({ code: 0 }), ...quiet });
  assert.match(missingRemote.lines.at(-1), /^Next: install Chromium first .* then check that https:\/\/www\.example\.com\/ is reachable/);
});

const FORBIDDEN = ['bound axe candidates', 'acknowledged digest', 'digest', 'checkpoint', 'jsonl', 'adopt', 'proposal', 'evidenceid', 'nodeid', 'scoreable'];

test('agent prompt points to the readable audit skill beside the CLI', async () => {
  const prompt = agentPrompt();
  assert.equal(prompt.split('\n').length, 3);
  assert.match(prompt, /http:\/\/127\.0\.0\.1:3000\//);
  assert.match(prompt, /evidence\/audit-manifest\.json/);
  const [, skill] = prompt.match(/Follow the installed audit skill at "([^"]+)"/);
  assert.equal(skill, path.join(root, 'skills/a11y-audit/SKILL.md'));
  const prose = prompt.replace(skill, '').toLowerCase();
  for (const term of FORBIDDEN) assert.ok(!prose.includes(term), term);
  const contents = await fs.readFile(skill, 'utf8');
  assert.match(contents, /^---\nname: a11y-audit\n/);
});

test('audit skill references are reachable through relative links', async () => {
  const directory = path.join(root, 'skills/a11y-audit');
  const skill = await fs.readFile(path.join(directory, 'SKILL.md'), 'utf8');
  const links = [...skill.matchAll(/\]\((references\/[^)#]+)(?:#([^)]*))?\)/g)];
  const references = await fs.readdir(path.join(directory, 'references'));
  assert.deepEqual([...new Set(links.map(([, reference]) => reference))].sort(), references.map(name => `references/${name}`).sort());
  for (const [, reference, fragment] of links) {
    const contents = await fs.readFile(path.join(directory, reference), 'utf8');
    if (!fragment) continue;
    const headings = [...contents.matchAll(/^#{1,6} (.+)$/gm)]
      .map(([, heading]) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-'));
    assert.ok(headings.includes(fragment), `${reference}#${fragment}`);
  }
});

test('README first screen: value, scan try-out, init command, prompt, screenshot, then limits', async () => {
  const readme = await fs.readFile(path.join(root, 'README.md'), 'utf8');
  const prompts = [...readme.matchAll(/Read the evidence rules at "([^"]+)"/g)].map(([, skill]) => skill);
  assert.deepEqual(prompts, ['AUDIT_SKILL_PATH', 'AUDIT_SKILL_PATH']);
  const firstScreen = readme.slice(0, readme.indexOf('\n## '));
  const order = [
    firstScreen.indexOf('Find accessibility problems'),
    firstScreen.indexOf(`npx -y a11y-agent-kit@${KIT_RELEASE} scan `),
    firstScreen.indexOf(`npx -y a11y-agent-kit@${KIT_RELEASE} init`),
    firstScreen.indexOf('paste the prompt printed by `init`'),
    firstScreen.indexOf('](docs/assets/sample-report.svg)'),
  ];
  assert.ok(order.every(index => index >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(readme.indexOf('## Limits') > readme.indexOf('## What `init` does'));
  assert.ok(readme.indexOf('## Upgrade from') > readme.indexOf('## Limits'), 'upgrade notes follow the usage sections');
  assert.ok(firstScreen.includes(`npx -y a11y-agent-kit@${KIT_RELEASE} init --install --write\n`), 'the init command installs Chromium and writes MCP settings in one run');
  assert.ok(!/until that version is on npm/i.test(readme), 'no pre-release wording once the version ships');
  for (const term of FORBIDDEN.slice(0, 2)) assert.ok(!firstScreen.includes(term));
  assert.match(readme, /Validation on real third-party sites remains open/);
});

test('sample report screenshot is a reasonably sized PNG, kept as text, without local paths', async () => {
  // The PNG sits base64-encoded in a text SVG, so the committed file is ASCII and the screenshot bytes are unchanged.
  const svg = await fs.readFile(path.join(root, 'docs/assets/sample-report.svg'), 'utf8');
  assert.ok(Buffer.byteLength(svg) < 400 * 1024, `bytes ${Buffer.byteLength(svg)}`);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="(\d+)" height="(\d+)"[^>]* role="img"/);
  assert.match(svg, /<title id="title">[^<]+<\/title>/);
  const localPaths = ['Users', 'home', 'private'].map(directory => `/${directory}/`);
  for (const marker of [...localPaths, 'file:', '<script']) assert.equal(svg.includes(marker), false, marker);
  assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(svg), 'ASCII only');
  const [, width, height] = svg.match(/width="(\d+)" height="(\d+)"/).map(Number);
  const png = Buffer.from(svg.match(/href="data:image\/png;base64,([A-Za-z0-9+/=]+)"/)[1], 'base64');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height]);
  assert.ok(width >= 1200 && width <= 1400, `width ${width}`);
  assert.ok(height >= 600 && height <= 1800, `height ${height}`);
  for (const marker of [...localPaths, 'tEXt', 'iTXt', 'zTXt', 'eXIf']) assert.equal(png.includes(Buffer.from(marker)), false, marker);
});

test('init CLI runs in a fresh directory and keeps one plain-text error line for bad input', async t => {
  const cwd = await fs.realpath(await tempDir(t));
  let response;
  try { response = { ...await execute(process.execPath, [cli, 'init', 'http://127.0.0.1:4999/'], { cwd, timeout: 90000 }), code: 0 }; }
  catch (error) { response = { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
  assert.ok([0, 1].includes(response.code), response.stderr);
  assert.match(response.stdout, /Created evidence\/audit-manifest\.json/);
  assert.match(response.stdout, /Browser for Playwright 1\.64\.1\n   With Google Chrome or Microsoft Edge installed, no download is needed\./);
  assert.ok(response.stdout.includes(agentPrompt({ url: 'http://127.0.0.1:4999/' }).split('\n')[0]));
  assert.ok(response.stdout.includes(agentPrompt().split('\n')[1]));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(cwd, 'evidence/audit-manifest.json'), 'utf8')), { projectRoot: cwd, url: 'http://127.0.0.1:4999/' });
  const bad = await execute(process.execPath, [cli, 'init', '--nope'], { cwd }).catch(error => error);
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^a11y-agent-kit init: Unknown option "--nope"\. Usage:/);
});

test('--client never writes through a symlinked settings directory', async t => {
  for (const [client, file, existing] of [['cursor', '.cursor/mcp.json', '{"mcpServers":{"mine":{"command":"x"}}}\n'], ['codex', '.codex/config.toml', 'model = "x"\n']]) {
    for (const present of [true, false]) {
      const cwd = await tempDir(t), outside = await tempDir(t);
      const target = path.join(outside, path.basename(file));
      if (present) await fs.writeFile(target, existing);
      await fs.symlink(outside, path.join(cwd, path.dirname(file)));
      const result = await runInit(['--write', '--client', client], { cwd, env: {}, probe: ok, ...quiet });
      assert.equal(result.snippets[0].state, 'linked', `${client} ${present}`);
      assert.ok(result.lines.some(line => /symlink/.test(line)));
      assert.deepEqual(await fs.readdir(outside), present ? [path.basename(file)] : []);
      if (present) assert.equal(await fs.readFile(target, 'utf8'), existing);
    }
  }
});

test('the TOML merge leaves every other spelling of the entry, and text it cannot read as TOML, unchanged', async t => {
  const merge = async text => {
    const cwd = await tempDir(t), file = path.join(cwd, '.codex/config.toml');
    await fs.mkdir(path.dirname(file)); await fs.writeFile(file, text);
    const { snippets: [snippet] } = await runInit(['--write', '--client', 'codex'], { cwd, env: {}, probe: ok, ...quiet });
    return { state: snippet.state, text: await fs.readFile(file, 'utf8'), snippet: snippet.text };
  };
  for (const [text, state] of [
    ['[mcp_servers]\na11y-agent-kit = { command = "node", args = ["old.js"] }\n', 'different'],
    ['mcp_servers.a11y-agent-kit.command = "node"\n', 'different'],
    ['[mcp_servers]\n"a11y-agent-kit".command = "node"\n', 'different'],
    ['["mcp_servers".a11y-agent-kit]\ncommand = "node"\n', 'different'],
    ['[mcp_servers.a11y-agent-kit.env]\nA = "b"\n', 'different'],
    ['mcp_servers = { a11y-agent-kit = { command = "node" } }\n', 'different'],
    ['mcp_servers = { other = { command = "node" } }\n', 'unreadable'],
    ['[[mcp_servers]]\nname = "x"\n', 'unreadable'],
    ['{"mcpServers": {}}\n', 'unreadable'],
    ['notes = """\nnever closed\n', 'unreadable'],
    ["notes = '''\nnever closed\n", 'unreadable'],
    ['args = ["a",\n', 'unreadable'],
    ['just some words\n', 'unreadable'],
  ]) {
    const result = await merge(text);
    assert.equal(result.state, state, text); assert.equal(result.text, text);
  }
  // Mentions in comments and strings are not entries; ordinary multi-line values are kept.
  for (const text of ['# [mcp_servers.a11y-agent-kit]\nmodel = "x" # a11y-agent-kit\n', 'notes = """\n[mcp_servers.a11y-agent-kit]\n"""\n',
    'args = [\n  "a#b", # comment ]\n  "c",\n]\n[mcp_servers.other]\ncommand = "say \\"hi\\""\r\n', "[projects.'/x/y']\ntrust_level = \"trusted\"\n", '']) {
    const result = await merge(text);
    assert.equal(result.state, 'merged', text);
    assert.ok(result.text.startsWith(text) && result.text.endsWith(result.snippet));
  }
});

test('an installed but broken Chrome is not answered with Chromium download advice, and an empty --browser is refused', async t => {
  const cwd = await tempDir(t);
  let installs = 0;
  const broken = async () => ({ ok: false, missing: false, explicit: true, name: 'chrome', detail: 'it crashed' });
  for (const extra of [[], ['--install']]) {
    const result = await runInit(['--browser', 'chrome', ...extra], { cwd, env: {}, probe: broken, install: async () => { installs++; return { code: 0 }; }, ...quiet });
    assert.equal(result.exitCode, 1);
    assert.ok(result.lines.includes('   Google Chrome is installed but did not start: it crashed'));
    assert.ok(!result.lines.some(line => /--install/.test(line) && /download/.test(line)));
  }
  assert.equal(installs, 0);
  for (const value of ['', ' ']) assert.throws(() => parseInitArgs(['--browser', value]), InitError);
  const failed = await runInit(['--install'], { cwd, env: {}, probe: missing, install: async () => ({ code: 1 }), ...quiet });
  assert.doesNotMatch(failed.lines.at(-1), /rerun init with --install/, '--install was already given');
});

test('init with an installed browser that does not start: --install downloads Chromium and uses it, otherwise two ways out are named', async t => {
  const cwd = await tempDir(t);
  const init = async (args, name, code = 0) => {
    const installs = [];
    const result = await runInit(args, { cwd, env: {}, ...quiet, install: async options => { installs.push(options.force); return { code }; },
      probe: async () => installs.length && code === 0 ? { ok: true, name: 'chromium', version: '1' } : { ok: false, missing: false, explicit: false, name, detail: 'it crashed' } });
    return { ...result, installs, text: result.lines.join('\n') };
  };
  const replaced = await init(['--install'], 'chrome');
  assert.equal(replaced.exitCode, 0); assert.deepEqual(replaced.installs, [false]);
  assert.match(replaced.text, /Google Chrome is installed but did not start: it crashed\. Downloading Playwright Chromium to use instead/);
  assert.ok(replaced.lines.includes('   OK: Playwright Chromium 1'));
  assert.deepEqual((await init(['--install'], 'chromium')).installs, [true]);
  const advice = await init([], 'chrome');
  assert.equal(advice.exitCode, 1); assert.deepEqual(advice.installs, []);
  assert.match(advice.text, /   Repair or update Google Chrome, or rerun init with --install to download Playwright Chromium and use it instead\./);
  assert.doesNotMatch(advice.text, /   or rerun init/);
  assert.match(advice.lines.at(-1), /^Next: fix the browser problem above first/);
  assert.doesNotMatch((await init(['--install'], 'chrome', 1)).text, /rerun init with --install/);
});

test('a symlinked settings directory is reported as such whatever it points to, with and without --client', async t => {
  for (const args of [['--write'], ['--write', '--client', 'cursor']]) {
    const outside = await tempDir(t);
    await fs.writeFile(path.join(outside, 'mcp.json'), '{}'); await fs.writeFile(path.join(outside, 'plain'), '');
    for (const target of [outside, path.join(outside, 'plain'), path.join(outside, 'gone')]) {
      const cwd = await tempDir(t);
      await fs.symlink(target, path.join(cwd, '.cursor'));
      const { snippets } = await runInit(args, { cwd, env: {}, probe: ok, ...quiet });
      assert.equal(snippets.find(snippet => snippet.client === 'cursor').state, 'linked', `${args} ${path.basename(target)}`);
    }
    assert.equal(await fs.readFile(path.join(outside, 'mcp.json'), 'utf8'), '{}');
  }
});
