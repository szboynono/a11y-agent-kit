// `scan <url>`: one command from a URL to automated axe candidates, with a human summary and an unreviewed HTML view.
// Unit parts inject fetch, DNS, the browser probe and collection; the end-to-end part runs real Chromium on loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { parseScanArgs, workspaceName, resolveRedirects, runScan, formatScanSummary, ScanError, SCAN_HTML_NAME } from '../src/scan.js';
import { renderScanReportHtml } from '../src/audit/report-html.js';
import { summarizeAudit } from '../src/audit/review.js';
import { INSTALL_COMMAND, KIT_RELEASE } from '../src/init.js';
import { browserChoice, configureBrowser } from '../src/browsers.js';
import { fixture } from './helpers.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = (args, options = {}) => execute(process.execPath, [cli, ...args], { maxBuffer: 64 * 1024 * 1024, ...options })
  .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
const tmp = async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'a11y-scan-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

test('scan argument parsing: one http(s) URL, optional --html [PATH.html], --json, --dir, --install; anything else exits 64', () => {
  assert.deepEqual(parseScanArgs(['https://example.com/']), { url: 'https://example.com/', html: false, json: false, dir: undefined, browser: undefined, install: false, help: false });
  assert.deepEqual(parseScanArgs(['--html', 'https://example.com/a']), { url: 'https://example.com/a', html: true, json: false, dir: undefined, browser: undefined, install: false, help: false });
  assert.deepEqual(parseScanArgs(['https://example.com/', '--html', 'out/scan-unreviewed.HTML', '--json', '--dir', 'w', '--install']),
    { url: 'https://example.com/', html: 'out/scan-unreviewed.HTML', json: true, dir: 'w', browser: undefined, install: true, help: false });
  for (const url of ['https://example.com/index.html', 'https://example.com/unreviewed.html']) {
    assert.deepEqual(parseScanArgs(['--html', url]), { url, html: true, json: false, dir: undefined, browser: undefined, install: false, help: false });
  }
  // Built at run time: the public content scan rejects literal machine paths in tracked files.
  const drivePath = ['C', ':/reports/scan-unreviewed.html'].join('');
  assert.equal(parseScanArgs(['https://example.com/', '--html', drivePath]).html, drivePath, 'a drive letter is not a URL scheme');
  assert.equal(parseScanArgs(['https://example.com/', '--browser', 'chrome']).browser, 'chrome');
  assert.equal(parseScanArgs(['--help']).help, true);
  assert.equal(parseScanArgs(['-h']).help, true);
  for (const args of [[], ['ftp://example.com/'], ['not a url'], ['https://user:pw@example.com/'], ['https://a.example/', 'https://b.example/'],
    ['https://example.com/', '--bogus'], ['https://example.com/', '--json', '--json'], ['https://example.com/', '--dir'], ['https://example.com/', '--dir', '--json'],
    ['https://example.com/', '--html', 'a.html', '--html'], ['https://example.com/', '--browser'], ['https://example.com/', '--browser', '--json'], ['https://example.com/', '--browser', 'chrome', '--browser', 'msedge'], ['https://example.com/', '--dir', 'a', '--dir', 'b'], ['https://example.com/', '']]) {
    assert.throws(() => parseScanArgs(args), error => error instanceof ScanError && error.exitCode === 64, JSON.stringify(args));
  }
});

test('workspace names are lowercase host names, punycode for IDN, host_port for a port, and never path segments', () => {
  assert.equal(workspaceName('https://Example.COM/some/path?q=1'), 'example.com');
  assert.equal(workspaceName('https://bücher.example/'), 'xn--bcher-kva.example');
  assert.equal(workspaceName('http://127.0.0.1:8080/'), '127.0.0.1_8080');
  assert.equal(workspaceName('https://example.com:443/'), 'example.com');
  assert.equal(workspaceName('http://[::1]:3000/'), 'ipv6_--1_3000');
  assert.equal(workspaceName('https://example.com./'), 'example.com');
  const long = `https://${Array.from({ length: 4 }, () => 'a'.repeat(62)).join('.')}:65535/`;
  assert.ok(Buffer.byteLength(workspaceName(long)) <= 255);
  const cut = workspaceName(`https://${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(7)}.example/`);
  assert.ok(cut.length <= 200 && !cut.endsWith('.'), cut);
  for (const url of ['http://../', 'http://./', 'http://.hidden.example/', 'http://a_b..example/']) {
    const name = workspaceName(url);
    assert.match(name, /^[a-z0-9_][a-z0-9._-]*$/, url);
    assert.ok(!['.', '..'].includes(name) && !name.includes('/') && !name.includes('\\'), url);
  }
});

/** A scripted fetch: `routes[url]` is { status, location } or an Error. Every requested URL is recorded. */
function scriptedFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, redirect: init?.redirect });
    const route = routes[url];
    if (route instanceof Error) throw route;
    if (!route) throw new Error(`unexpected request ${url}`);
    const headers = new Headers(route.location === undefined ? {} : { location: route.location });
    return { status: route.status, headers, body: { cancel: async () => {} } };
  };
  return { fetch, calls };
}
const publicDns = { name: 'table', lookup: async host => host.endsWith('.internal.example') ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '93.184.215.14', family: 4 }] };
const chainOf = n => Object.fromEntries(Array.from({ length: n + 1 }, (_, i) => [`https://h${i}.example/`, i < n ? { status: 302, location: `https://h${i + 1}.example/` } : { status: 200 }]));
const rejects = async (promise, reason) => assert.rejects(promise, error => error instanceof ScanError && error.exitCode === 2 && error.reason === reason && error.message.length > 0);

test('redirect preflight follows up to five hops through the navigation floors and DNS checks, without following anything else', async () => {
  const none = scriptedFetch({ 'https://example.com/': { status: 200 } });
  assert.deepEqual(await resolveRedirects('https://example.com/', { fetch: none.fetch, resolver: publicDns }),
    { startUrl: 'https://example.com/', finalUrl: 'https://example.com/', status: 200, chain: [{ url: 'https://example.com/', status: 200 }] });
  assert.equal(none.calls[0].redirect, 'manual');

  const cross = scriptedFetch({ 'http://example.com/': { status: 301, location: 'https://example.com/' }, 'https://example.com/': { status: 302, location: '/en/home' }, 'https://example.com/en/home': { status: 200 } });
  const two = await resolveRedirects('http://example.com/', { fetch: cross.fetch, resolver: publicDns });
  assert.equal(two.finalUrl, 'https://example.com/en/home');
  assert.deepEqual(two.chain.map(hop => hop.status), [301, 302, 200]);

  const five = scriptedFetch(chainOf(5));
  assert.equal((await resolveRedirects('https://h0.example/', { fetch: five.fetch, resolver: publicDns })).finalUrl, 'https://h5.example/');
  const six = scriptedFetch(chainOf(6));
  await rejects(resolveRedirects('https://h0.example/', { fetch: six.fetch, resolver: publicDns }), 'redirect_limit');
  assert.equal(six.calls.length, 6, 'the sixth Location is never requested');

  const cases = [
    [{ 'https://example.com/': { status: 302, location: 'http://example.com/' } }, 'scheme_downgrade'],
    [{ 'https://example.com/': { status: 302, location: 'http://127.0.0.1/' } }, 'scheme_downgrade'],
    [{ 'http://example.com/': { status: 302, location: 'http://127.0.0.1:8080/' } }, 'private_network_target'],
    [{ 'http://example.com/': { status: 302, location: 'http://169.254.169.254/latest/' } }, 'private_network_target'],
    [{ 'https://example.com/': { status: 302, location: 'https://db.internal.example/' } }, 'private_network_target'],
    [{ 'https://example.com/': { status: 302 } }, 'missing_location'],
    [{ 'https://example.com/': { status: 302, location: 'javascript:alert(1)' } }, 'non_http_scheme'],
    [{ 'https://example.com/': { status: 302, location: 'https://user:pw@example.com/' } }, 'credentials_in_url'],
    [{ 'https://example.com/': { status: 302, location: 'https://example.com/b' }, 'https://example.com/b': { status: 302, location: '/' } }, 'redirect_loop'],
    [{ 'https://example.com/': new TypeError('fetch failed') }, 'network_error'],
  ];
  for (const [routes, reason] of cases) {
    const start = Object.keys(routes)[0];
    await rejects(resolveRedirects(start, { fetch: scriptedFetch(routes).fetch, resolver: publicDns }), reason);
  }
  // A private start (the caller's own dev server) may redirect within private space; metadata stays blocked.
  const local = scriptedFetch({ 'http://127.0.0.1:3000/': { status: 302, location: 'http://localhost:3001/app' }, 'http://localhost:3001/app': { status: 200 } });
  assert.equal((await resolveRedirects('http://127.0.0.1:3000/', { fetch: local.fetch, resolver: publicDns })).finalUrl, 'http://localhost:3001/app');
  await rejects(resolveRedirects('http://127.0.0.1:3000/', { fetch: scriptedFetch({ 'http://127.0.0.1:3000/': { status: 302, location: 'http://169.254.169.254/' } }).fetch, resolver: publicDns }), 'private_network_target');
  // A start URL whose own address is cloud metadata is refused before any request.
  const meta = scriptedFetch({});
  await rejects(resolveRedirects('http://169.254.169.254/', { fetch: meta.fetch, resolver: publicDns }), 'private_network_target');
  assert.equal(meta.calls.length, 0);
});

const candidate = (n, extra = {}) => ({ candidateId: `candidate-${String(n).padStart(4, '0')}`, source: 'axe', disposition: 'violations', ruleId: `rule-${n}`, criterionIds: ['1.4.3'],
  evidenceIds: ['ev-0003'], targets: [{ selector: [`#el-${n}`], failureSummary: 'Fix it' }], status: 'needs_review', ...extra });
function collectionFixture({ candidates = [candidate(1)], status = 'collected', errors = [], impact = 'serious' } = {}) {
  const rules = candidates.map(item => ({ id: item.ruleId, impact, help: `Help for ${item.ruleId}`, tags: ['wcag2aa', 'wcag143'], nodes: [{ target: item.targets[0].selector, html: '<div data-secret="RAW-HTML-SNIPPET">', failureSummary: 'Fix it' }] }));
  return {
    kind: 'audit', runId: '11111111-2222-4333-8444-555555555555', status, startedAt: '2026-12-14T00:00:00.000Z', completedAt: '2026-12-14T00:00:09.000Z',
    reportPath: '/w/evidence/audit-11111111-2222-4333-8444-555555555555/audit-x.json', reportDigest: 'sha256:abc',
    manifest: { projectRoot: '/w', url: 'https://example.com/' }, navigation: { finalUrl: 'https://example.com/', redirects: 0 },
    standard: { version: '2.2', targetLevel: 'AA', criteriaTotal: 2, criteria: [{ id: '1.4.3', level: 'AA', title: 'Contrast (Minimum)', url: 'https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum' }, { id: '4.1.2', level: 'A', title: 'Name, Role, Value' }] },
    summary: { plannedActions: 12, executedActions: 12, successfulActions: 12, failedActions: 0, notRunActions: 0, candidates: candidates.length, wholeCriteriaAssessed: 0, conformanceStatus: 'not_assessed', durationMs: 8300 },
    records: [{ evidenceId: 'ev-0003', action: 'axe', success: true, json: 'ev-0003.json', result: { axe: { violations: rules.filter((_, i) => candidates[i].disposition === 'violations'), incomplete: rules.filter((_, i) => candidates[i].disposition === 'incomplete') } } }],
    candidates, coverage: [{ id: '1.4.3', level: 'AA', status: 'needs_review' }, { id: '4.1.2', level: 'A', status: 'not_tested' }], errors, limitations: ['Limit one.'],
  };
}

test('the human summary says automated and unreviewed first, groups by severity, caps at 20 and names the next step', () => {
  const many = Array.from({ length: 25 }, (_, i) => candidate(i + 1, i % 5 === 0 ? { disposition: 'incomplete' } : {}));
  const text = formatScanSummary(collectionFixture({ candidates: many }), {
    redirect: { startUrl: 'http://example.com/', finalUrl: 'https://example.com/', chain: [{ url: 'http://example.com/', status: 301 }, { url: 'https://example.com/', status: 200 }] },
    workspace: '/w', evidenceBytes: 34 * 1024 * 1024, htmlPath: '/w/evidence/a11y-scan-unreviewed.html',
  });
  const lines = text.split('\n');
  assert.match(lines[0], /automated axe results, not reviewed findings/);
  assert.match(text, /http:\/\/example\.com\/ \(301\) → https:\/\/example\.com\/ \(200\)/);
  assert.match(text, /Workspace: +\/w/);
  assert.match(text, /12 of 12 actions succeeded in 8\.3 s/);
  assert.match(text, /34\.0 MiB/);
  assert.match(text, /25 candidates \(20 axe violations, 5 incomplete: need a manual check\)/);
  assert.match(text, /showing 20 of 25/);
  assert.equal(lines.filter(line => /^ {2}\[(critical|serious|moderate|minor|unknown)\]/.test(line)).length, 20);
  assert.ok(lines.filter(line => /^ {2}\[/.test(line)).every(line => line.includes('] violation · ')), 'violations come before incomplete results of the same severity');
  assert.match(text, /SC 1\.4\.3/);
  assert.match(text, /#el-2/);
  assert.match(text, /ev-0003/);
  assert.match(text, /No WCAG success criterion was assessed as a whole/);
  assert.match(text, /HTML \(unreviewed automated scan\): \/w\/evidence\/a11y-scan-unreviewed\.html/);
  assert.match(text, new RegExp(`npx -y a11y-agent-kit@${KIT_RELEASE.replaceAll('.', '\\.')} init`));
  assert.doesNotMatch(text, /RAW-HTML-SNIPPET/);
  // Each listed candidate carries axe's one-line description; an evidence file path is printed once, then only its ID.
  const listed = lines.findIndex(line => /^ {2}\[/.test(line));
  assert.equal(lines[listed + 1], `      axe: Help for ${lines[listed].match(/· (rule-\d+) ·/)[1]}`);
  assert.equal(text.split('ev-0003.json').length - 1, 1, 'the evidence path appears once');
  assert.equal(lines.filter(line => /^ {6}first: .* · evidence ev-0003$/.test(line)).length, 19);

  const hostile = collectionFixture({ candidates: [candidate(1, { targets: [{ selector: [['#host', 'button']] }] })] });
  hostile.navigation.finalUrl = "https://example.com/?a=1&b=$(touch x)'q";
  const quoted = formatScanSummary(hostile, { workspace: '/w' });
  assert.ok(quoted.includes(`init 'https://example.com/?a=1&b=$(touch x)'\\''q'`), quoted);
  assert.match(quoted, /first: #host >>> button/);
  hostile.navigation.finalUrl = `https://example.com/?q=${"'".repeat(300)}${'x'.repeat(900)}`;
  const next = formatScanSummary(hostile, { workspace: '/w' }).split('\n').at(-1);
  assert.match(next, /^ {2}npx -y a11y-agent-kit@\S+ init '.*'$/, 'a long URL is clipped before quoting, so the quote stays closed');
  assert.equal(next.replace(/'\\''/g, '').split("'").length, 3, next.slice(0, 80));
  assert.match(quoted, /1 target/);

  const partial = formatScanSummary(collectionFixture({ candidates: [], status: 'partial', errors: [{ code: 'AUDIT_ACTION_FAILED', message: 'one action failed' }] }),
    { redirect: { startUrl: 'https://example.com/', finalUrl: 'https://example.com/', chain: [{ url: 'https://example.com/', status: 200 }] }, workspace: '/w', evidenceBytes: 10 });
  assert.match(partial, /0 candidates/);
  assert.match(partial, /No candidates does not mean the page is accessible/);
  assert.match(partial, /partial: 1 error/i);
  assert.match(partial, /AUDIT_ACTION_FAILED/);
});

test('runScan: a missing browser stops with exit 2 unless --install or an interactive yes downloads it once', async t => {
  const cwd = await tmp(t);
  const collected = collectionFixture();
  const deps = (overrides = {}) => {
    const calls = { collect: 0, install: 0, ask: 0, probe: 0 }, output = { out: '', err: '' };
    let installed = false;
    return { calls, output, options: {
      cwd, out: text => { output.out += text; }, err: text => { output.err += text; },
      fetch: scriptedFetch({ 'https://example.com/': { status: 200 } }).fetch, resolver: publicDns,
      probe: async () => { calls.probe++; return installed ? { ok: true, version: '150' } : { ok: false, missing: true }; },
      install: async ({ stdio }) => { calls.install++; calls.stdio = stdio; installed = true; return { code: 0 }; },
      collect: async manifest => { calls.collect++; return { ...collected, manifest: { ...collected.manifest, ...manifest } }; },
      evidenceSize: async () => 0, writeHtml: async () => ({}), isTTY: false, ask: async () => { calls.ask++; return 'n'; },
      ...overrides,
    } };
  };
  let d = deps();
  assert.equal((await runScan(['https://example.com/'], d.options)).exitCode, 2);
  assert.equal(d.calls.collect, 0); assert.equal(d.calls.install, 0); assert.equal(d.calls.ask, 0);
  assert.ok(d.output.err.includes(INSTALL_COMMAND));
  assert.ok(d.output.err.includes('--install'));

  d = deps({ isTTY: true });
  assert.equal((await runScan(['https://example.com/'], d.options)).exitCode, 2);
  assert.equal(d.calls.ask, 1); assert.equal(d.calls.install, 0); assert.equal(d.calls.collect, 0);

  d = deps({ isTTY: true, ask: async () => 'y' });
  assert.equal((await runScan(['https://example.com/'], d.options)).exitCode, 0);
  assert.equal(d.calls.install, 1); assert.equal(d.calls.collect, 1);

  d = deps();
  assert.equal((await runScan(['https://example.com/', '--install'], d.options)).exitCode, 0);
  assert.equal(d.calls.install, 1); assert.equal(d.calls.ask, 0); assert.equal(d.calls.collect, 1);
  assert.deepEqual(d.calls.stdio, ['inherit', 2, 2], 'the download never writes to stdout');
  assert.match(d.output.out, /^a11y-agent-kit scan: automated axe results, not reviewed findings/);
  const manifest = JSON.parse(await fs.readFile(path.join(cwd, 'a11y-audits/example.com/evidence/audit-manifest.json'), 'utf8'));
  assert.deepEqual(manifest, { projectRoot: path.join(cwd, 'a11y-audits/example.com'), url: 'https://example.com/' });

  d = deps({ collect: async () => ({ ...collected, status: 'partial', errors: [{ code: 'X', message: 'y' }] }), probe: async () => ({ ok: true }) });
  assert.equal((await runScan(['https://example.com/'], d.options)).exitCode, 2, 'a partial collection is a run error');
  d = deps({ probe: async () => ({ ok: true }) });
  assert.equal((await runScan(['ftp://example.com/'], d.options)).exitCode, 64);
  assert.equal(d.calls.probe, 0);
  d = deps({ probe: async () => ({ ok: true }), fetch: scriptedFetch({ 'https://example.com/': { status: 302, location: 'http://example.com/' } }).fetch });
  assert.equal((await runScan(['https://example.com/'], d.options)).exitCode, 2);
  assert.match(d.output.err, /scheme_downgrade|HTTPS to HTTP/);
  assert.equal(d.calls.collect, 0);
});

test('runScan keeps a manifest it did not write and refuses a symlinked workspace', async t => {
  const cwd = await tmp(t);
  const base = { cwd, out: () => {}, err: () => {}, fetch: scriptedFetch({ 'https://example.com/': { status: 200 } }).fetch, resolver: publicDns,
    probe: async () => ({ ok: true }), collect: async manifest => ({ ...collectionFixture(), manifest }), evidenceSize: async () => 0, writeHtml: async () => ({}) };
  const custom = { projectRoot: cwd, url: 'http://127.0.0.1:3000/', viewport: { width: 1280, height: 800 } };
  await fs.mkdir(path.join(cwd, 'evidence'));
  await fs.writeFile(path.join(cwd, 'evidence/audit-manifest.json'), JSON.stringify(custom));
  let used;
  assert.equal((await runScan(['https://example.com/', '--dir', '.'], { ...base, collect: async manifest => { used = manifest; return { ...collectionFixture(), manifest }; } })).exitCode, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(cwd, 'evidence/audit-manifest.json'), 'utf8')), custom);
  assert.deepEqual(used, { projectRoot: cwd, url: 'https://example.com/' });

  // A plain { projectRoot, url } manifest, as init writes it, is also kept in a --dir workspace.
  const other = await fs.mkdtemp(path.join(cwd, 'init-'));
  const initManifest = { projectRoot: other, url: 'http://127.0.0.1:3000/' };
  await fs.mkdir(path.join(other, 'evidence'));
  await fs.writeFile(path.join(other, 'evidence/audit-manifest.json'), JSON.stringify(initManifest));
  let out = '';
  assert.equal((await runScan(['https://example.com/', '--dir', other], { ...base, out: text => { out += text; } })).exitCode, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(other, 'evidence/audit-manifest.json'), 'utf8')), initManifest);
  assert.match(out, /was left unchanged; this scan used https:\/\/example\.com\//);

  await fs.mkdir(path.join(cwd, 'real'));
  await fs.mkdir(path.join(cwd, 'outside'));
  await fs.symlink(path.join(cwd, 'real'), path.join(cwd, 'link'));
  await fs.mkdir(path.join(cwd, 'ws'));
  await fs.symlink(path.join(cwd, 'outside'), path.join(cwd, 'ws/evidence'));
  for (const dir of ['link', 'link/sub', 'ws']) {
    let err = '', collected = 0;
    const exit = (await runScan(['https://example.com/', '--dir', dir], { ...base, err: text => { err += text; }, collect: async () => { collected++; return collectionFixture(); } })).exitCode;
    assert.equal(exit, 64, dir);
    assert.match(err, /symlink/, dir);
    assert.equal(collected, 0, dir);
  }
  assert.deepEqual(await fs.readdir(path.join(cwd, 'real')), [], 'nothing was created through the link');
  assert.deepEqual(await fs.readdir(path.join(cwd, 'outside')), [], 'no manifest was written through an evidence link');
  // A --dir whose evidence directory is a link, and the default a11y-audits directory, are checked before any probe or request.
  let early = 0;
  assert.equal((await runScan(['https://example.com/', '--dir', 'ws'], { ...base, probe: async () => { early++; return { ok: true }; } })).exitCode, 64);
  assert.equal(early, 0);
  const elsewhere = await tmp(t);
  await fs.symlink(path.join(cwd, 'outside'), path.join(elsewhere, 'a11y-audits'));
  let probed = 0;
  assert.equal((await runScan(['https://example.com/'], { ...base, cwd: elsewhere, probe: async () => { probed++; return { ok: true }; } })).exitCode, 64);
  assert.equal(probed, 0);
});

test('runScan picks the browser the probe finds: Chromium, Chrome, Edge or none; --browser and A11Y_AGENT_KIT_BROWSER choose one', async t => {
  const cwd = await tmp(t);
  // A probe that knows which browsers are installed, the way src/browsers.js selectBrowser answers.
  const installed = present => async ({ choice }) => {
    const order = choice === 'auto' ? ['chromium', 'chrome', 'msedge'] : [choice];
    const name = order.find(candidate => present.includes(candidate));
    const versions = { chromium: '156.0.8078.4', chrome: '159.0.8154.59', msedge: '158.0.1.2' };
    return name ? { ok: true, name, version: versions[name], explicit: choice !== 'auto' }
      : { ok: false, missing: true, explicit: choice !== 'auto', name: choice === 'auto' ? 'chromium' : choice, message: `${choice} is not installed (test probe).` };
  };
  const scan = async (args, present, env = {}) => {
    const seen = {}, output = { out: '', err: '' };
    const { exitCode } = await runScan(['https://example.com/', ...args], { cwd, env, out: text => { output.out += text; }, err: text => { output.err += text; },
      fetch: scriptedFetch({ 'https://example.com/': { status: 200 } }).fetch, resolver: publicDns, probe: async options => { seen.choice = options.choice; return (seen.result = await installed(present)(options)); },
      install: async () => { seen.install = true; return { code: 1 }; }, isTTY: false, evidenceSize: async () => 0, writeHtml: async () => ({}),
      collect: async manifest => ({ ...collectionFixture(), manifest, versions: { node: process.versions.node, browser: seen.result.version, browserName: seen.result.name } }) });
    return { exitCode, seen, ...output };
  };
  for (const [present, name, label] of [[['chromium'], 'chromium', 'Playwright Chromium 156.0.8078.4'], [['chrome'], 'chrome', 'Google Chrome 159.0.8154.59'], [['msedge'], 'msedge', 'Microsoft Edge 158.0.1.2']]) {
    const run = await scan([], present);
    assert.equal(run.exitCode, 0, run.err); assert.equal(run.seen.choice, 'auto'); assert.equal(run.seen.result.name, name);
    assert.ok(run.out.includes(`Browser:    ${label}`), run.out);
    assert.equal(/Note: .*may differ slightly from the pinned Chromium/.test(run.out), name !== 'chromium', `${name}: version note`);
  }
  const none = await scan([], []);
  assert.equal(none.exitCode, 2); assert.ok(none.err.includes(INSTALL_COMMAND)); assert.match(none.err, /Google Chrome and Microsoft Edge are not installed/);

  // Explicit choices win over auto and over the environment, and never fall back or offer a Chromium download.
  const flag = await scan(['--browser', 'msedge'], ['chromium', 'chrome', 'msedge'], { A11Y_AGENT_KIT_BROWSER: 'chrome' });
  assert.equal(flag.exitCode, 0); assert.equal(flag.seen.choice, 'msedge'); assert.match(flag.out, /Browser: {4}Microsoft Edge/);
  const fromEnv = await scan([], ['chromium', 'chrome'], { A11Y_AGENT_KIT_BROWSER: 'chrome' });
  assert.equal(fromEnv.exitCode, 0); assert.equal(fromEnv.seen.choice, 'chrome');
  const absent = await scan(['--browser', 'chrome', '--install'], ['chromium']);
  assert.equal(absent.exitCode, 2); assert.equal(absent.seen.install, undefined, 'no Chromium download for a missing Chrome');
  assert.match(absent.err, /chrome is not installed/);
  const badFlag = await scan(['--browser', 'firefox'], ['chromium']);
  assert.equal(badFlag.exitCode, 64); assert.match(badFlag.err, /chromium\|chrome\|msedge/); assert.equal(badFlag.seen.choice, undefined, 'checked before the probe');
  const badEnv = await scan([], ['chromium'], { A11Y_AGENT_KIT_BROWSER: 'safari' });
  assert.equal(badEnv.exitCode, 64); assert.match(badEnv.err, /A11Y_AGENT_KIT_BROWSER/);
});

test('runScan hands its browser to that collection only, and never downloads Chromium for a broken chosen Chrome', async t => {
  const cwd = await tmp(t);
  let given, installs = 0, err = '';
  const options = { cwd, env: {}, out: () => {}, err: text => { err += text; }, fetch: scriptedFetch({ 'https://example.com/': { status: 200 } }).fetch, resolver: publicDns, isTTY: false,
    evidenceSize: async () => 0, install: async () => { installs++; return { code: 0 }; }, probe: async () => ({ ok: true, name: 'chrome', version: '1' }),
    collect: async (manifest, settings) => { given = settings; return { ...collectionFixture(), manifest }; } };
  configureBrowser(undefined);
  assert.equal((await runScan(['https://example.com/'], options)).exitCode, 0);
  assert.deepEqual(given, { browser: 'chrome' });
  assert.match(err, /in Google Chrome \.\.\./);
  assert.equal(browserChoice({ env: {} }), 'auto', 'a scan leaves no process-wide choice behind');
  assert.equal((await runScan(['https://example.com/'], { ...options, collect: async () => { throw new Error('boom'); } })).exitCode, 2);
  assert.equal(browserChoice({ env: {} }), 'auto');
  err = '';
  const broken = async () => ({ ok: false, missing: false, explicit: true, name: 'chrome', detail: 'it crashed' });
  assert.equal((await runScan(['https://example.com/', '--browser', 'chrome', '--install'], { ...options, probe: broken })).exitCode, 2);
  assert.equal(installs, 0); assert.match(err, /Google Chrome is installed but did not start: it crashed/);
});

test('scan with an installed browser that does not start: --install downloads Chromium and uses it, otherwise two ways out are named', async t => {
  const cwd = await tmp(t);
  const scan = async (args, name, { env = {}, code = 0 } = {}) => {
    const seen = { installs: [], probes: 0 }; let err = '';
    const { exitCode } = await runScan(['https://example.com/', ...args], { cwd, env, out: () => {}, err: text => { err += text; }, isTTY: true, ask: async () => { throw new Error('never asked'); },
      fetch: scriptedFetch({ 'https://example.com/': { status: 200 } }).fetch, resolver: publicDns, evidenceSize: async () => 0,
      probe: async ({ choice }) => { seen.probes++; return seen.installs.length && code === 0 ? { ok: true, name: 'chromium', version: '1' } : { ok: false, missing: false, explicit: choice !== 'auto', name, detail: 'it crashed' }; },
      install: async options => { seen.installs.push(options.force); return { code }; },
      collect: async (manifest, { browser }) => { seen.used = browser; return { ...collectionFixture(), manifest }; } });
    return { exitCode, seen, err };
  };
  const replaced = await scan(['--install'], 'chrome');
  assert.equal(replaced.exitCode, 0, replaced.err); assert.equal(replaced.seen.used, 'chromium'); assert.deepEqual(replaced.seen.installs, [false]);
  assert.match(replaced.err, /Google Chrome is installed but did not start: it crashed\. Downloading Playwright Chromium to use instead/);
  const repaired = await scan(['--install'], 'chromium');
  assert.equal(repaired.exitCode, 0); assert.deepEqual(repaired.seen.installs, [true], 'an installed but broken Chromium needs a forced reinstall');
  const advice = await scan([], 'chrome');
  assert.equal(advice.exitCode, 2); assert.deepEqual(advice.seen.installs, []);
  assert.match(advice.err, /Google Chrome is installed but did not start: it crashed/);
  assert.match(advice.err, /Repair or update Google Chrome, or rerun scan with --install to download Playwright Chromium and use it instead\./);
  const failed = await scan(['--install'], 'chrome', { code: 1 });
  assert.equal(failed.exitCode, 2); assert.doesNotMatch(failed.err, /rerun scan with --install/);
  for (const [args, env] of [[['--browser', 'chrome', '--install'], {}], [['--install'], { A11Y_AGENT_KIT_BROWSER: 'chrome' }]]) {
    const chosen = await scan(args, 'chrome', { env });
    assert.equal(chosen.exitCode, 2); assert.deepEqual(chosen.seen.installs, []); assert.equal(chosen.seen.used, undefined);
    assert.match(chosen.err, /Google Chrome is installed but did not start/); assert.doesNotMatch(chosen.err, /--install|download/i);
  }
  // The same after the user accepted the download in a terminal; declining it still names --install.
  for (const [answer, installs] of [['y', 1], ['n', 0]]) {
    let text = '', count = 0;
    const { exitCode } = await runScan(['https://example.com/'], { cwd, env: {}, out: () => {}, err: chunk => { text += chunk; }, isTTY: true, ask: async () => answer,
      probe: async () => ({ ok: false, missing: true, name: 'chromium' }), install: async () => { count++; return { code: 1 }; } });
    assert.equal(exitCode, 2); assert.equal(count, installs); assert.ok(text.includes(INSTALL_COMMAND));
    assert.equal(/rerun scan with --install/.test(text), answer === 'n', `answered ${answer}`);
  }
  // Nothing installed and the download already failed: --install is not suggested again.
  let err = '';
  await runScan(['https://example.com/', '--install'], { cwd, env: {}, out: () => {}, err: text => { err += text; }, isTTY: false, probe: async () => ({ ok: false, missing: true, name: 'chromium' }), install: async () => ({ code: 1 }) });
  assert.ok(err.includes(INSTALL_COMMAND)); assert.doesNotMatch(err, /rerun scan with --install/);
});

test('runScan writes a11y-audits/.gitignore only when it creates a11y-audits, and only prints a hint for --dir', async t => {
  const base = cwd => ({ cwd, out: () => {}, fetch: scriptedFetch({ 'https://example.com/': { status: 200 } }).fetch, resolver: publicDns,
    probe: async () => ({ ok: true }), collect: async manifest => ({ ...collectionFixture(), manifest }), evidenceSize: async () => 0, writeHtml: async () => ({}) });
  const scan = async (cwd, args = []) => {
    let err = '';
    const { exitCode } = await runScan(['https://example.com/', ...args], { ...base(cwd), err: text => { err += text; } });
    assert.equal(exitCode, 0, err);
    return err;
  };

  // First scan in a directory: a11y-audits is new, so it gets a .gitignore that ignores everything in it.
  const fresh = await tmp(t);
  const created = await scan(fresh);
  const ignore = path.join(fresh, 'a11y-audits/.gitignore');
  assert.match(await fs.readFile(ignore, 'utf8'), /^\*$/m);
  assert.match(created, /a11y-audits\/\.gitignore/);
  // Later scans find a11y-audits already there and leave the file alone, even after the user edits it.
  await fs.writeFile(ignore, '# mine\n');
  const again = await scan(fresh);
  assert.equal(await fs.readFile(ignore, 'utf8'), '# mine\n');
  assert.doesNotMatch(again, /gitignore/);

  // An a11y-audits directory that already exists (from 0.3.0, or made by the user) gets no .gitignore.
  const existing = await tmp(t);
  await fs.mkdir(path.join(existing, 'a11y-audits'));
  await scan(existing);
  await assert.rejects(fs.lstat(path.join(existing, 'a11y-audits/.gitignore')), { code: 'ENOENT' });
  // Nor does a deleted .gitignore come back.
  await fs.rm(ignore);
  await scan(fresh);
  await assert.rejects(fs.lstat(ignore), { code: 'ENOENT' });

  // --dir writes nothing outside the workspace it was given and prints one hint line instead.
  const custom = await tmp(t);
  const hinted = await scan(custom, ['--dir', 'audits/site']);
  assert.equal(hinted.split('\n').filter(line => /gitignore/.test(line)).length, 1);
  assert.match(hinted, /audits\/site/);
  await assert.rejects(fs.lstat(path.join(custom, 'a11y-audits')), { code: 'ENOENT' });
  for (const file of ['audits/.gitignore', 'audits/site/.gitignore', '.gitignore']) await assert.rejects(fs.lstat(path.join(custom, file)), { code: 'ENOENT' }, file);

  // A failed URL check creates nothing.
  const failed = await tmp(t);
  const refused = await runScan(['https://example.com/'], { ...base(failed), err: () => {}, fetch: scriptedFetch({ 'https://example.com/': { status: 302, location: 'http://example.com/' } }).fetch });
  assert.equal(refused.exitCode, 2);
  assert.deepEqual(await fs.readdir(failed), []);
});

test('the unreviewed scan view: banner, candidates by criterion with violations and incomplete apart, whitelisted fields only', () => {
  const report = collectionFixture({ candidates: [
    candidate(1), candidate(2, { disposition: 'incomplete', criterionIds: ['4.1.2'], targets: [{ selector: ['<script>alert(1)</script>'], failureSummary: '<img src=x onerror=1>' }] }),
    candidate(3, { criterionIds: [] }),
  ] });
  report.records[0].result.axe.violations.push({ id: 'unrelated', impact: 'critical', help: 'x', nodes: [{ html: 'RAW-HTML-SNIPPET-2' }] });
  const html = renderScanReportHtml(report);
  assert.match(html, /<title>Unreviewed automated scan/);
  assert.match(html, /<h1>Unreviewed automated scan<\/h1>/);
  assert.match(html, /No finding has been reviewed\. WCAG conformance was not assessed\./);
  assert.ok(html.indexOf('id="sc-1.4.3"') < html.indexOf('id="sc-4.1.2"'));
  assert.match(html, /axe violations/);
  assert.match(html, /axe incomplete: needs a manual check/);
  assert.match(html, /No WCAG criterion mapped/);
  assert.match(html, /rule-1/);
  assert.match(html, /serious/);
  assert.match(html, /Help for rule-1/);
  assert.match(html, /ev-0003/);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script') && !html.includes('<img'));
  assert.doesNotMatch(html, /RAW-HTML-SNIPPET/);
  assert.match(html, /content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"/);
  assert.doesNotMatch(html.replace(/<style>[\s\S]*?<\/style>/, ''), /independently reviewed|Awaiting review|Confirmed/i);
  // The browser that ran the collection, with the pinned-version note for a system browser; nothing for older collections.
  assert.doesNotMatch(html, /<dt>Browser<\/dt>/);
  const chrome = renderScanReportHtml({ ...report, versions: { node: '22', browser: '159.0.8154.59', browserName: 'chrome' } });
  assert.match(chrome, /<dt>Browser<\/dt><dd>Google Chrome 159\.0\.8154\.59<br>[^<]*may differ slightly from the pinned Chromium/);
  const pinned = renderScanReportHtml({ ...report, versions: { node: '22', browser: '156.0.8078.4', browserName: 'chromium' } });
  assert.match(pinned, /<dt>Browser<\/dt><dd>Playwright Chromium 156\.0\.8078\.4<\/dd>/);
  for (const value of [null, {}, { kind: 'audit-proposal' }, { kind: 'audit' }, { kind: 'audit', candidates: {} }]) {
    assert.throws(() => renderScanReportHtml(value), { code: 'INVALID_AUDIT_REPORT' });
  }
});

// Real Chromium on loopback: CLI exit codes and help, workspace and evidence layout, the unreviewed HTML and its checks,
// --json equal to summarizeAudit, a second run beside the first, and a cross-port redirect into a default workspace.
test('scan end to end on a loopback site', { timeout: 240000 }, async t => {
  const site = await fixture(t);
  const work = await tmp(t);

  const help = await run(['--help']);
  assert.equal(help.code, 0);
  assert.ok(help.stdout.split('\n').length > 10 && help.stdout.includes('scan <url>') && help.stdout.includes('init'));
  assert.equal((await run([])).code, 1, 'no arguments is still a usage error');
  assert.equal((await run(['scan', '--help'])).code, 0);
  const unknown = await run(['bogus']);
  assert.equal(unknown.code, 1);
  assert.equal(JSON.parse(unknown.stdout).errors[0].code, 'USAGE');
  const usage = await run(['scan']);
  assert.equal(usage.code, 64);
  assert.match(usage.stderr, /a11y-agent-kit scan: /);

  const first = await run(['scan', site.url, '--html', '--dir', work], { cwd: work });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /^a11y-agent-kit scan: automated axe results, not reviewed findings/);
  const htmlPath = path.join(work, 'evidence', SCAN_HTML_NAME);
  assert.equal(SCAN_HTML_NAME, 'a11y-scan-unreviewed.html');
  assert.ok(first.stdout.includes(htmlPath));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(work, 'evidence/audit-manifest.json'), 'utf8')), { projectRoot: work, url: site.url });
  const html = await fs.readFile(htmlPath, 'utf8');
  assert.match(html, /<h1>Unreviewed automated scan<\/h1>/);
  const runs = async () => (await fs.readdir(path.join(work, 'evidence'))).filter(name => /^audit-[0-9a-f-]{36}$/.test(name));
  const [runDir] = await runs();
  const collectionName = (await fs.readdir(path.join(work, 'evidence', runDir))).find(name => /^audit-[0-9a-f-]{36}\.json$/.test(name));
  const collectionPath = path.join(work, 'evidence', runDir, collectionName);

  // The view serves its own checks: zero axe WCAG violations, one main landmark, a single h1, in three engines.
  const server = http.createServer((request, response) => response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const viewUrl = `http://127.0.0.1:${server.address().port}/`;
  for (const engine of [chromium, firefox, webkit]) {
    const browser = await engine.launch();
    try {
      const page = await (await browser.newContext()).newPage();
      await page.goto(viewUrl);
      assert.equal(await page.getByRole('main').count(), 1, engine.name());
      assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1, engine.name());
      assert.equal(await page.getByRole('heading', { level: 1 }).textContent(), 'Unreviewed automated scan');
      if (engine === chromium) {
        await page.setViewportSize({ width: 1280, height: 800 });
        const [wrap, main] = await Promise.all([page.locator('.layout').boundingBox(), page.locator('main').boundingBox()]);
        assert.ok(main.width > wrap.width * 0.9, `main fills the layout at desktop width (${main.width} of ${wrap.width})`);
        const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
        assert.deepEqual(result.violations.map(rule => rule.id), []);
      }
    } finally { await browser.close(); }
  }

  // audit-report accepts the raw collection only under an "unreviewed" file name, never bounded, never altered.
  const defaultOut = await run(['audit-report', collectionPath]);
  assert.equal(defaultOut.code, 0, defaultOut.stdout);
  const written = JSON.parse(defaultOut.stdout);
  assert.equal(written.source, 'unreviewed-scan');
  assert.equal(written.outPath, collectionPath.replace(/\.json$/, '.unreviewed-scan.html'));
  await fs.symlink(path.join(work, 'missing-target'), path.join(work, 'evidence', 'dangling'));
  for (const args of [['--out', path.join(work, 'report.html')], ['--out', path.join(work, 'scan-unreviewed.html')], ['--out', path.join(work, 'evidence', 'dangling', 'scan-unreviewed.html')], ['--bounded', '--out', path.join(work, 'unreviewed-dir')], ['--screenshots']]) {
    const refused = await run(['audit-report', collectionPath, ...args]);
    assert.equal(refused.code, 1, args.join(' '));
    assert.equal(JSON.parse(refused.stdout).errors[0].code, 'INVALID_AUDIT_REPORT');
  }

  const second = await run(['scan', site.url, '--json', '--dir', work], { cwd: work });
  assert.equal(second.code, 0, second.stderr);
  assert.equal((await runs()).length, 2, 'the first run is kept');
  const summary = JSON.parse(second.stdout);
  const secondPath = summary.reportPath;
  assert.deepEqual(summary, summarizeAudit(JSON.parse(await fs.readFile(secondPath, 'utf8'))));

  // A collection whose source changed, or whose bytes were edited, is not rendered.
  await fs.writeFile(path.join(work, 'added.txt'), 'changed');
  const expired = await run(['audit-report', collectionPath, '--out', path.join(work, 'x-unreviewed.html')]);
  assert.equal(expired.code, 1);
  assert.match(JSON.parse(expired.stdout).errors[0].message, /expired|changed/i);
  await fs.rm(path.join(work, 'added.txt'));
  const bytes = await fs.readFile(secondPath, 'utf8');
  const edited = bytes.replace(/"durationMs":\s*\d+/, '"durationMs":1');
  assert.notEqual(edited, bytes, 'the edit really changes the file');
  // An allowed output path, so the edited collection is the only possible reason to refuse.
  const reportOut = path.join(path.dirname(secondPath), 'y-unreviewed.html');
  assert.equal((await run(['audit-report', secondPath, '--out', reportOut])).code, 0, 'the intact collection renders there');
  await fs.rm(reportOut);
  await fs.writeFile(secondPath, edited);
  const tampered = await run(['audit-report', secondPath, '--out', reportOut]);
  assert.equal(tampered.code, 1);
  assert.match(JSON.parse(tampered.stdout).errors[0].message, /AUDIT_REPORT_INTEGRITY_MISMATCH/);
  await assert.rejects(fs.lstat(reportOut), { code: 'ENOENT' });

  // Cross-port redirect: the workspace is named after the final host and port, under ./a11y-audits.
  const redirector = http.createServer((request, response) => response.writeHead(302, { location: site.url }).end());
  await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { redirector.closeAllConnections(); redirector.close(resolve); }));
  const start = `http://127.0.0.1:${redirector.address().port}/`;
  const cwd = await tmp(t);
  const third = await run(['scan', start], { cwd });
  assert.equal(third.code, 0, third.stderr);
  assert.ok(third.stdout.includes(`${start} (302) → ${site.url} (200)`));
  const workspace = path.join(cwd, 'a11y-audits', `127.0.0.1_${new URL(site.url).port}`);
  assert.equal(JSON.parse(await fs.readFile(path.join(workspace, 'evidence/audit-manifest.json'), 'utf8')).url, site.url);
});
