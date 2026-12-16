// Browser choice: an installed Playwright Chromium first, then system Chrome, then Edge; an explicit choice wins.
// Launches are injected, so these tests never start a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BROWSERS, BROWSER_ENV, PINNED_CHROMIUM_VERSION, pinnedChromiumVersion, parseBrowserChoice, browserChoice, selectBrowser, launchBrowser, browserLabel, versionNote,
  configureBrowser, BrowserChoiceError } from '../src/browsers.js';

const missing = name => Object.assign(new Error(name === 'chromium'
  ? "browserType.launch: Executable doesn't exist at /cache/chromium/chrome"
  : `browserType.launch: Chromium distribution '${name}' is not found at /Applications/${name}`), {});
// A fake browser type whose installed set is `present`; records every launch it is asked for.
function fakeType(present, versions = { chromium: PINNED_CHROMIUM_VERSION, chrome: '159.0.8154.59', msedge: '158.0.1.2' }) {
  const launches = [];
  return { launches, launch: async options => {
    const name = options.channel ?? 'chromium';
    launches.push({ name, options });
    if (!present.includes(name)) throw missing(name);
    return { version: () => versions[name], close: async () => {} };
  } };
}

test('the choice comes from --browser, then A11Y_AGENT_KIT_BROWSER, then auto; unknown names are usage errors', () => {
  assert.deepEqual(BROWSERS, ['chromium', 'chrome', 'msedge']);
  assert.equal(BROWSER_ENV, 'A11Y_AGENT_KIT_BROWSER');
  assert.equal(parseBrowserChoice(undefined), 'auto');
  assert.equal(parseBrowserChoice(''), 'auto');
  for (const name of BROWSERS) assert.equal(parseBrowserChoice(name), name);
  assert.equal(parseBrowserChoice('Chrome'), 'chrome', 'names are case-insensitive');
  for (const bad of ['firefox', 'edge', 'auto ', 'chrome-beta']) {
    assert.throws(() => parseBrowserChoice(bad, '--browser'), error => error instanceof BrowserChoiceError && /--browser/.test(error.message) && /chromium\|chrome\|msedge/.test(error.message), bad);
  }
  assert.equal(browserChoice({ env: {} }), 'auto');
  assert.equal(browserChoice({ env: { [BROWSER_ENV]: 'msedge' } }), 'msedge');
  assert.equal(browserChoice({ flag: 'chrome', env: { [BROWSER_ENV]: 'msedge' } }), 'chrome', 'the flag wins over the environment');
  assert.throws(() => browserChoice({ env: { [BROWSER_ENV]: 'safari' } }), error => error instanceof BrowserChoiceError && error.message.includes(BROWSER_ENV));
});

test('auto picks Chromium, else Chrome, else Edge, and reports every missing browser when none is installed', async () => {
  for (const [present, expected] of [[['chromium', 'chrome', 'msedge'], 'chromium'], [['chromium'], 'chromium'], [['chrome'], 'chrome'], [['msedge'], 'msedge'], [['chrome', 'msedge'], 'chrome']]) {
    const type = fakeType(present);
    const picked = await selectBrowser({ choice: 'auto', browserType: type });
    assert.equal(picked.ok, true, present.join());
    assert.equal(picked.name, expected, present.join());
    assert.equal(picked.explicit, false);
    assert.deepEqual(type.launches.map(launch => launch.name), BROWSERS.slice(0, BROWSERS.indexOf(expected) + 1), 'stops at the first that starts');
    assert.equal(type.launches.at(-1).options.headless, true);
  }
  const none = await selectBrowser({ choice: 'auto', browserType: fakeType([]) });
  assert.equal(none.ok, false); assert.equal(none.missing, true); assert.equal(none.explicit, false);
  assert.deepEqual(none.tried.map(row => row.name), BROWSERS);
  assert.ok(none.tried.every(row => row.missing));
});

test('an explicit choice launches only that browser and says clearly when it is missing', async () => {
  for (const name of BROWSERS) {
    const type = fakeType(BROWSERS.filter(other => other !== name));
    const result = await selectBrowser({ choice: name, browserType: type });
    assert.equal(result.ok, false, name); assert.equal(result.missing, true); assert.equal(result.explicit, true);
    assert.deepEqual(type.launches.map(launch => launch.name), [name], 'no fallback for an explicit choice');
    assert.match(result.message, new RegExp(browserLabel(name)));
  }
  const chrome = await selectBrowser({ choice: 'chrome', browserType: fakeType(['chromium', 'chrome']) });
  assert.deepEqual([chrome.ok, chrome.name, chrome.version], [true, 'chrome', '159.0.8154.59']);
  // A browser that exists but fails to start is not reported as missing, and auto does not hide the failure.
  const broken = { launch: async () => { throw new Error('browserType.launch: Target page, context or browser has been closed'); } };
  const failed = await selectBrowser({ choice: 'auto', browserType: broken });
  assert.equal(failed.ok, false); assert.equal(failed.missing, false); assert.match(failed.detail, /has been closed/);
});

test('an empty configured choice means auto, a per-launch choice wins, and labels ignore inherited names', async () => {
  for (const value of ['', null, undefined]) { configureBrowser(value); assert.equal(browserChoice({ env: {} }), 'auto'); }
  const type = fakeType(['chromium', 'chrome']);
  assert.equal((await launchBrowser({}, { browserType: type, env: {}, choice: 'chrome' })).name, 'chrome');
  assert.equal((await launchBrowser({}, { browserType: type, env: {} })).name, 'chromium', 'the per-launch choice is not remembered');
  assert.equal(browserLabel('toString'), 'Chromium');
});

test('launchBrowser uses the configured choice, keeps the auto pick for later launches and reports name and version', async () => {
  configureBrowser(undefined);
  const type = fakeType(['chrome']);
  const first = await launchBrowser({ args: ['--x'] }, { browserType: type, env: {} });
  assert.equal(first.name, 'chrome'); assert.equal(first.browser.version(), '159.0.8154.59');
  assert.deepEqual(type.launches.at(-1).options.args, ['--x'], 'launch options pass through');
  const before = type.launches.length;
  await launchBrowser({}, { browserType: type, env: {} });
  assert.equal(type.launches.length, before + 1, 'the second launch goes straight to the browser that worked');
  configureBrowser('msedge');
  await assert.rejects(launchBrowser({}, { browserType: type, env: {} }), error => error.code === 'AUDIT_BROWSER_NOT_FOUND' && /Microsoft Edge/.test(error.message));
  configureBrowser(undefined);
  await assert.rejects(launchBrowser({}, { browserType: fakeType([]), env: { [BROWSER_ENV]: 'nope' } }), error => error instanceof BrowserChoiceError);
});

test('a system browser whose version differs from the pinned Chromium gets a note', () => {
  assert.equal(versionNote({ name: 'chromium', version: PINNED_CHROMIUM_VERSION }), null);
  assert.equal(versionNote({ name: 'chrome', version: PINNED_CHROMIUM_VERSION }), null);
  assert.match(versionNote({ name: 'chrome', version: '159.0.8154.59' }), /may differ slightly from the pinned Chromium/);
  assert.match(versionNote({ name: 'msedge', version: '158.0.1.2' }), new RegExp(PINNED_CHROMIUM_VERSION.replaceAll('.', '\\.')));
  assert.match(PINNED_CHROMIUM_VERSION, /^\d+\.\d+\.\d+\.\d+$/);
});

// --- CLI and MCP: the same choice reaches serve and the audit commands, and the collection records the browser. ---
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { Client } from '@modelcontextprotocol/client';
import { mcpTransport } from './mcp-transport.js';
import { fixture } from './helpers.js';

const exec = promisify(execFile);
const cli = async (args, env = {}) => exec(process.execPath, ['src/cli.js', ...args], { env: { ...process.env, ...env } })
  .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
const installed = async name => (await selectBrowser({ choice: name })).ok;

test('serve and the audit commands refuse an unknown --browser or A11Y_AGENT_KIT_BROWSER with the JSON usage error', async () => {
  for (const [args, env] of [[['serve', '--browser', 'firefox']], [['serve', '--browser']], [['serve', '--browser', '']], [['audit', 'm.json', '--browser', ' ']], [['serve'], { [BROWSER_ENV]: 'safari' }],
    [['audit', 'm.json', '--browser', 'edge']], [['audit-live', '--browser', 'chrome', '--browser', 'msedge', 'm.json']], [['audit-agent', 'm.json'], { [BROWSER_ENV]: 'x' }]]) {
    const result = await cli(args, env);
    assert.equal(result.code, 1, JSON.stringify(args));
    const body = JSON.parse(result.stdout);
    assert.equal(body.errors[0].code, 'USAGE', JSON.stringify(args));
    assert.match(body.errors[0].message, /chromium\|chrome\|msedge/);
  }
  assert.equal((await cli(['serve', '--help'])).code, 0, '--help still works');
});

async function auditWith(t, args, env = {}) {
  const site = await fixture(t);
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'a11y-browser-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const manifestPath = path.join(dir, 'manifest.json');
  await fs.writeFile(manifestPath, JSON.stringify({ projectRoot: site.projectRoot, url: site.url, actions: [{ action: 'axe' }] }));
  const result = await cli(['audit', manifestPath, ...args], env);
  return { result, report: JSON.parse(result.stdout) };
}

test('a real audit records the browser that ran it', { timeout: 120_000 }, async t => {
  const { result, report } = await auditWith(t, ['--browser', 'chromium']);
  assert.equal(result.code, 0, result.stdout.slice(0, 500));
  assert.equal(report.versions.browserName, 'chromium');
  assert.equal(report.versions.browser, PINNED_CHROMIUM_VERSION);
});

test('a real audit runs on an installed Google Chrome when it is chosen', { timeout: 120_000 }, async t => {
  if (!await installed('chrome')) { t.skip('Google Chrome is not installed on this machine'); return; }
  const { result, report } = await auditWith(t, [], { [BROWSER_ENV]: 'chrome' });
  assert.equal(result.code, 0, result.stdout.slice(0, 500));
  assert.equal(report.versions.browserName, 'chrome');
  assert.equal(report.status, 'collected');
});

test('MCP serve uses the same choice: an explicitly chosen browser that is missing fails a11y_audit_start clearly', { timeout: 60_000 }, async t => {
  const absent = !await installed('msedge') ? 'msedge' : !await installed('chrome') ? 'chrome' : null;
  if (!absent) { t.skip('Chrome and Edge are both installed; no missing browser to choose'); return; }
  const site = await fixture(t);
  const client = new Client({ name: 'browser-choice', version: '1' }, { capabilities: {} });
  const transport = mcpTransport({ command: process.execPath, args: ['src/cli.js', 'serve'], env: { [BROWSER_ENV]: absent }, stderr: 'pipe' });
  t.after(() => client.close());
  await client.connect(transport, { mode: 'auto' });
  const start = (await client.callTool({ name: 'a11y_audit_start', arguments: { manifest: { projectRoot: site.projectRoot, url: site.url, startupAxe: false } } })).structuredContent;
  assert.equal(start.success, false, JSON.stringify(start).slice(0, 500));
  assert.equal(start.error.code, 'AUDIT_SESSION_START_FAILED', 'the 0.1.1 code is kept');
  assert.match(start.error.message, new RegExp(`${browserLabel(absent)} was chosen with --browser ${absent} or ${BROWSER_ENV}=${absent}, but it is not installed`));
  await client.close();
});

test('the pinned version comes from the playwright-core that Playwright uses, not from another hoisted copy', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'a11y-pinned-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const install = async (directory, name, version) => {
    const target = path.join(root, directory);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
    await fs.writeFile(path.join(target, 'index.js'), '');
    if (version) await fs.writeFile(path.join(target, 'browsers.json'), JSON.stringify({ browsers: [{ name: 'chromium', browserVersion: version }] }));
  };
  // npm lays a consumer install out this way when @axe-core/playwright brings a newer playwright-core.
  await install('node_modules/playwright-core', 'playwright-core', '999.0.0.1');
  await install('node_modules/playwright', 'playwright');
  await install('node_modules/playwright/node_modules/playwright-core', 'playwright-core', '100.0.0.1');
  assert.equal(pinnedChromiumVersion(path.join(root, 'kit.js')), '100.0.0.1');
  assert.equal(pinnedChromiumVersion(path.join(os.tmpdir(), 'no-such-install', 'kit.js')), null);
});
