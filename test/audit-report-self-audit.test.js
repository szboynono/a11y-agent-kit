// Self-audit of the product's own report HTML: the single file, the bounded index and detail page, and the MCP page,
// served over loopback with their original CSP and checked by the production collectAudit route (WCAG axe tags),
// plus a supplementary direct AxeBuilder pass under real dark-mode emulation (the product has no theme option).
// The report AX regression uses Chromium's computed accessibility tree (CDP); its engine-independent part,
// Playwright's DOM-derived ARIA snapshot and role queries, also runs in Firefox and WebKit. Native Firefox and
// WebKit trees are not read. Rule-based checks do not establish conformance and no assistive technology is operated.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { collectAudit } from '../src/audit/collect.js';
import { decodePng } from '../src/audit/pixels.js';
import { auditAxeTags, DEFAULT_AUDIT_SELECTION } from '../src/audit/schema.js';
import { REPORT_TOKENS, loadReportContext, renderAuditReportHtml, renderBoundedAuditReportHtml, renderMcpAuditReportHtml } from '../src/audit/report-html.js';
import { externalProbe } from './helpers.js';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">';
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

// Deterministic synthetic fixture: every conditional block the renderers draw for findings, review states,
// screenshots, gaps, duplicates, inventory, references, errors and navigation. No clock, no randomness.
function png(width, height) {
  const crc = bytes => { let c = ~0; for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return ~c >>> 0; };
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const finding = (id, criterionId, extra = {}) => ({
  id, title: `Title ${id}`, criterionId, target: { evidenceId: 'ev-0001', nodeId: `doc-1:${id}` }, evidenceIds: ['ev-0001'],
  observation: `Observation ${id}`, reason: `Reason ${id}`, applicability: 'a', exceptions: 'e', scope: 'This node only.', method: 'dom', source: 'agent', ...extra,
});
const decision = (findingId, verdict) => ({ findingId, verdict, reason: `Reviewer ${findingId}`,
  checks: { evidenceSupport: 'supported', criterionMapping: 'supported', scope: 'supported', prerequisites: verdict === 'supported' ? 'supported' : 'insufficient' } });
const titles = { '1.1.1': 'Non-text Content', '1.4.3': 'Contrast (Minimum)', '1.4.10': 'Reflow', '2.4.7': 'Focus Visible', '4.1.2': 'Name, Role, Value' };

function reviewedFixture() {
  const shared = { evidenceId: 'ev-0001', nodeId: 'doc-1:n000001' };
  const findings = [
    finding('f1', '4.1.2', { source: 'axe', axeCandidateId: 'ev-0001:button-name:0', target: shared, evidenceIds: ['ev-0001', 'ev-0002'],
      counterevidence: ['At 320 px the control kept no visible label.'], confidenceRationale: 'The DOM and the native ARIA snapshot agree.' }),
    finding('f2', '1.4.3', { target: { evidenceId: 'ev-0002', nodeId: 'doc-1:n000002' }, evidenceIds: ['ev-0002'] }),
    finding('f3', '1.4.10', { observation: `Horizontal scrolling appears at 320 CSS px. Überlauf, défilement, desplazamiento, προσκύλιση. ${'Long observation text. '.repeat(16)}` }),
    finding('f4', '2.4.7', { target: { evidenceId: 'ev-0003', nodeId: 'doc-1:n000004' }, evidenceIds: ['ev-0003'] }),
    finding('f5', '1.1.1', { source: 'axe', axeCandidateId: 'ev-0001:image-alt:0' }),
    finding('f6', '4.1.2', { target: { evidenceId: 'ev-0004', nodeId: 'doc-1:n000001' }, evidenceIds: ['ev-0004'] }),
  ];
  const decisions = [decision('f1', 'supported'), decision('f2', 'supported'), decision('f3', 'insufficient'), decision('f5', 'rejected'), decision('f6', 'insufficient')];
  const row = (id, extra = {}) => ({ ...findings.find(item => item.id === id), decision: decisions.find(item => item.findingId === id), ...extra });
  return {
    kind: 'audit-review', directEvidencePolicy: 'dom-predicates-v1', status: 'partial', runId: 'run-self-audit', reportDigest: 'sha256:self-audit',
    standard: { version: '2.2', targetLevel: 'AA', criteriaTotal: 55 }, createdAt: '2026-10-30T00:00:00.000Z',
    coverage: Object.entries(titles).map(([id, title]) => ({ id, level: id === '1.1.1' || id === '4.1.2' ? 'A' : 'AA', status: 'not_tested', title, url: `https://www.w3.org/TR/WCAG22/#sc${id}` })),
    auditor: { name: 'Maker' }, reviewer: { name: 'Checker' }, manifest: { url: 'http://127.0.0.1:1/' },
    navigation: { finalUrl: 'http://127.0.0.1:1/landed', redirects: 1, dnsCheck: { status: 'degraded', lookups: 2, failedLookups: 1, skippedLookups: 1 } },
    errors: [{ code: 'SYNTHETIC_ERROR', message: 'One planned action failed in the synthetic collection.' }],
    findings, decisions,
    confirmedFindings: [
      row('f1', { targetObservation: { selector: '#save', stableSelector: 'button[aria-label="Save"]', stableSelectorConfidence: 'unique-anchor', stableSelectorCheck: 'captured-dom' } }),
      row('f2', { targetObservation: { selector: '#notice' } }),
    ],
    verificationQueue: [
      row('f3', { targetObservation: { selector: `#${'deeply-nested-wrapper-'.repeat(12)}content` }, missingEvidence: ['A 320 px screenshot of the overflowing region.', 'The scroll width at 320 px.'] }),
      row('f4', { missingEvidence: ['A focused-state screenshot.'] }),
      row('f6', { targetObservation: { selector: '#save' }, missingEvidence: ['Whether this repeats f1.'] }),
    ],
    rejectedObservations: [row('f5', { targetObservation: { selector: 'img.logo' } })],
  };
}

async function renderSurfaces(evidence) {
  const report = reviewedFixture(), shot = png(64, 40);
  // Browser decoders can tolerate invalid scanline filters. Check the fixture before embedding it.
  const { width, height } = decodePng(shot);
  assert.deepEqual([width, height], [64, 40], 'screenshot fixture has the expected dimensions');
  const files = {
    'ev-0001.json': { evidenceId: 'ev-0001', after: { documentId: 'doc-1', stateId: 's1' }, result: { nodes: [{ nodeId: 'doc-1:n000001', selector: '#save' }] } },
    'ev-0002.json': { evidenceId: 'ev-0002', after: { documentId: 'doc-1', stateId: 's1' }, png: { sha256: createHash('sha256').update(shot).digest('hex'), width, height, bytes: shot.length }, result: { nodes: [] } },
    'ev-0004.json': { evidenceId: 'ev-0004', after: { documentId: 'doc-1', stateId: 's1' }, result: { nodes: [] } },
  };
  for (const [name, value] of Object.entries(files)) await fs.writeFile(path.join(evidence, name), JSON.stringify(value));
  await fs.writeFile(path.join(evidence, 'ev-0002.png'), shot);
  const loaded = await loadReportContext(path.join(evidence, 'reviewed.json'), report, { screenshots: true });
  const context = { ...loaded,
    inventory: [
      { observationId: 'obs-1', evidenceId: 'ev-0001', ruleId: 'button-name', ruleNodeIndex: 0, bucket: 'violations', target: ['#save'], binding: { status: 'bound' },
        authorDisposition: { status: 'linked', findingIds: ['f1'], reason: 'Same control as f1.' } },
      { observationId: 'obs-2', evidenceId: 'ev-0001', ruleId: 'color-contrast', ruleNodeIndex: 0, bucket: 'incomplete', target: ['#notice'], binding: { status: 'unbound' } },
    ],
    references: [
      { evidenceId: 'ev-0001', json: 'run/ev-0001.json', png: null, source: 'collection.records' },
      { evidenceId: 'ev-0002', json: 'run/ev-0002.json', png: 'run/ev-0002.png', source: 'collection.records' },
    ] };
  const pages = renderBoundedAuditReportHtml(report, context);
  const mcpReview = { ...report, reviewProgress: { submittedDecisions: report.decisions.length } };
  return {
    pages,
    surfaces: {
      '/single.html': renderAuditReportHtml(report, context),
      ...Object.fromEntries(pages.map(page => [`/bounded/${page.name}`, page.html])),
      '/mcp/page-1.html': renderMcpAuditReportHtml(mcpReview, 1),
    },
  };
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const headingLevels = html => [...html.matchAll(/<h([1-6])[\s>]/g)].map(hit => Number(hit[1]));
function headingProblems(levels, { requireH1 = true } = {}) {
  const problems = [];
  if (requireH1) {
    if (levels[0] !== 1) problems.push(`first heading is h${levels[0]}`);
    if (levels.filter(level => level === 1).length !== 1) problems.push('not exactly one h1');
  }
  levels.forEach((level, i) => { if (i && level > levels[i - 1] + 1) problems.push(`h${level} after h${levels[i - 1]} (heading ${i + 1})`); });
  return problems;
}
// One click target per <details>: each card's own disclosures, then the inventory box. Anchors are CSS-safe by fixture design.
function summarySelectors(html) {
  const selectors = [];
  for (const [, anchor, body] of html.matchAll(/<article class="finding" id="f-([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)) {
    assert.match(anchor, /^[a-z0-9-]+$/);
    const count = (body.match(/<details>/g) ?? []).length;
    for (let i = 1; i <= count; i++) selectors.push(`#f-${anchor} > .disc > details:nth-of-type(${i}) > summary`);
  }
  if (html.includes('<details class="box">')) selectors.push('details.box > summary');
  assert.equal(selectors.length, (html.match(/<details[\s>]/g) ?? []).length, 'every disclosure has one click target');
  return selectors;
}
const rgb = hex => `rgb(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;

async function scratch(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'a11y-report-self-audit-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const evidence = path.join(root, 'evidence');
  await fs.mkdir(evidence);
  return { root, evidence };
}

test('report surfaces are byte-stable, keep the CSP and fixed links, draw every fixture branch, and order their headings', async t => {
  const { evidence } = await scratch(t);
  const { pages, surfaces } = await renderSurfaces(evidence);
  assert.deepEqual(Object.keys(surfaces), ['/single.html', '/bounded/index.html', '/bounded/findings-0001.html', '/mcp/page-1.html']);
  assert.deepEqual(pages.map(page => page.findings), [0, 6]);
  assert.deepEqual((await renderSurfaces(evidence)).surfaces, surfaces, 'rendering twice gives identical bytes');
  for (const [name, html] of Object.entries(surfaces)) {
    t.diagnostic(`surface ${name} sha256 ${sha256(html)} bytes ${Buffer.byteLength(html)}`);
    assert.equal(html.split(CSP).length - 1, 1, `${name} keeps the original CSP`);
    assert.doesNotMatch(html, /<script|<link|<iframe|@import|url\(/i, name);
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(hit => hit[1]));
    for (const [, href] of html.matchAll(/\shref="([^"]+)"/g)) {
      assert.ok(href.startsWith('#') ? ids.has(href.slice(1)) : /^(?:index\.html|findings-\d{4}\.html|https:\/\/www\.w3\.org\/[^"]*)$/.test(href), `${name} href ${href}`);
    }
    assert.deepEqual(headingProblems(headingLevels(html)), [], `${name} heading order: ${headingLevels(html).join(' ')}`);
  }
  const single = surfaces['/single.html'], detail = surfaces['/bounded/findings-0001.html'], index = surfaces['/bounded/index.html'], mcp = surfaces['/mcp/page-1.html'];
  // Fixture health: the conditional blocks this audit claims to cover are actually drawn.
  for (const [html, name] of [[single, 'single'], [detail, 'detail']]) {
    for (const text of ['<img ', 'is shown under an earlier finding', 'Suspected duplicate', '<strong>Unavailable</strong> · Target selector:', '<strong>Missing</strong> · Review:',
      'Review verdict</dt><dd>insufficient', 'Rejected by reviewer', '<h5>Author&#39;s counterevidence</h5>', '<h5>Author&#39;s confidence rationale</h5>',
      'Coverage incomplete.', 'DNS check degraded', '<details class="box">', '<table><caption>', 'Adopted as ']) assert.ok(html.includes(text), `${name}: ${text}`);
    assert.equal((html.match(/<h4 class="f-title" id="ft-f\d">/g) ?? []).length, 6, `${name} cards stay h4 under their SC h3`);
  }
  assert.match(index, /<ol class="pages"><li><a href="findings-0001\.html">/); assert.match(index, /<details class="box">/);
  for (const text of ['Reviewer verdict: supported', 'Reviewer verdict: insufficient', 'Reviewer verdict: rejected', 'Unassessed', '<p>Page 1 of 1</p>']) assert.ok(mcp.includes(text), `mcp: ${text}`);
  // The MCP page has no SC grouping: its finding titles are direct subsections of the findings h2.
  assert.deepEqual([...mcp.matchAll(/<h(\d) class="f-title" id="ft-(\d+)">Finding \2<\/h\1>/g)].map(hit => `h${hit[1]}#${hit[2]}`), ['h3#1', 'h3#2', 'h3#3', 'h3#4', 'h3#5', 'h3#6']);
  assert.doesNotMatch(mcp, /<h4 class="f-title"/);
});

test('production collectAudit and a default CLI run find no WCAG axe violations or incompletes on any report surface; dark mode is checked directly', { timeout: 600_000 }, async t => {
  const { root, evidence } = await scratch(t);
  const { surfaces } = await renderSurfaces(evidence);
  const requests = [];
  const server = http.createServer((request, response) => {
    if (!externalProbe(request)) requests.push(`${request.method} ${request.url}`);
    const body = request.method === 'GET' ? surfaces[request.url] : undefined;
    if (body === undefined) { response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found'); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const tags = auditAxeTags(DEFAULT_AUDIT_SELECTION);
  assert.deepEqual(tags, WCAG_TAGS);

  // Collect first; assert after every run, so one failing sample still leaves complete diagnostics.
  // R0: the ordinary CLI audit command with the default plan (initial axe, 320 px, spacing, reset, eight Tab presses).
  const manifestPath = path.join(root, 'default-manifest.json');
  await fs.writeFile(manifestPath, JSON.stringify({ projectRoot: root, url: `${base}/single.html` }));
  let cliRun;
  try { cliRun = { ...await execute(process.execPath, [cli, 'audit', manifestPath, '--summary'], { maxBuffer: 16 * 1024 * 1024, timeout: 180_000 }), code: 0 }; }
  catch (error) { cliRun = { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }; }
  const cliSummary = (() => { try { return JSON.parse(cliRun.stdout); } catch { return {}; } })();
  const defaultRun = cliSummary.reportPath ? JSON.parse(await fs.readFile(cliSummary.reportPath, 'utf8')) : null;

  // R1-R3: explicit production plans. Each surface: collapsed axe at 1280, every disclosure opened by a real click,
  // expanded axe at 1280, then expanded axe at 320 px. Labels map axe and snapshot records to their sample.
  const plan = (start, segments) => {
    const actions = [], labels = [];
    const add = (action, label) => { actions.push(action); labels.push(label); };
    for (const { surface, navigate } of segments) {
      const html = surfaces[surface], selectors = summarySelectors(html), name = surface.slice(1).replace(/\.html$/, '');
      if (navigate) add({ action: 'navigate', path: surface });
      add({ action: 'snapshot' }, `${name}/1280/collapsed`); add({ action: 'axe' }, `${name}/1280/collapsed`);
      for (const selector of selectors) add({ action: 'click', selector });
      if (selectors.length) { add({ action: 'snapshot' }, `${name}/1280/expanded`); add({ action: 'axe' }, `${name}/1280/expanded`); }
      add({ action: 'viewport', width: 320, height: 640 });
      add({ action: 'snapshot' }, `${name}/320/${selectors.length ? 'expanded' : 'collapsed'}`); add({ action: 'axe' }, `${name}/320/${selectors.length ? 'expanded' : 'collapsed'}`);
      add({ action: 'viewport', width: 1280, height: 900 });
    }
    return { url: `${base}${start}`, actions, labels };
  };
  const runs = {
    single: plan('/single.html', [{ surface: '/single.html' }]),
    bounded: plan('/bounded/index.html', [{ surface: '/bounded/index.html' }, { surface: '/bounded/findings-0001.html', navigate: true }]),
    mcp: plan('/mcp/page-1.html', [{ surface: '/mcp/page-1.html' }]),
  };
  const results = {};
  for (const [name, run] of Object.entries(runs)) {
    results[name] = await collectAudit({ projectRoot: root, url: run.url, actions: run.actions, maxActions: 200, wallSeconds: 300, maxElements: 20000 });
  }

  // Supplementary: real dark-mode emulation of the unmodified documents, checked with the same WCAG tags directly.
  browser = await chromium.launch({ headless: true });
  const dark = [], titleStyles = new Map();
  for (const surface of Object.keys(surfaces)) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.route(/.*/, route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await page.goto(`${base}${surface}`);
    await page.emulateMedia({ colorScheme: 'dark' });
    const style = await page.locator('.f-title').evaluateAll(nodes => nodes.map(node => { const s = getComputedStyle(node); return `${s.fontSize} ${s.fontWeight} ${s.lineHeight}`; }));
    if (style.length) titleStyles.set(surface, style);
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const expanded of [false, true]) {
        await page.locator('details').evaluateAll((nodes, open) => nodes.forEach(node => { node.open = open; }), expanded);
        const axe = await new AxeBuilder({ page }).withTags(tags).analyze();
        const state = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
          background: getComputedStyle(document.body).backgroundColor, open: [...document.querySelectorAll('details')].map(node => node.open),
          headings: [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(node => Number(node.tagName[1])),
        }));
        dark.push({ label: `${surface.slice(1).replace(/\.html$/, '')}/dark/${width}/${expanded ? 'expanded' : 'collapsed'}`, expanded, width, axe, state });
      }
    }
    if (surface === '/single.html' || surface === '/bounded/findings-0001.html') {
      const dimensions = await page.locator('details[open] .shot img').evaluateAll(images => Promise.all(images.map(async image => {
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      })));
      assert.deepEqual(dimensions, [[64, 40]], `${surface}: expanded screenshot decodes at its intrinsic size`);
      t.diagnostic(`${surface} decoded screenshot ${dimensions[0].join('x')}`);
    }
    await context.close();
  }

  // Diagnostics for every sample before any gate.
  const brief = axe => `passes ${axe.passes.length} violations ${JSON.stringify(axe.violations.map(rule => ({ id: rule.id, impact: rule.impact, targets: rule.nodes.map(node => node.target) })))} incomplete ${JSON.stringify(axe.incomplete.map(rule => ({ id: rule.id, targets: rule.nodes.map(node => node.target) })))}`;
  t.diagnostic(`cli exit ${cliRun.code} status ${cliSummary.status} stderr ${cliRun.stderr.trim()}`);
  for (const record of defaultRun?.records ?? []) if (record.action === 'axe') t.diagnostic(`default single/1280/collapsed ${brief(record.result.axe)}`);
  for (const [name, run] of Object.entries(runs)) {
    t.diagnostic(`run ${name} status ${results[name].status} errors ${JSON.stringify(results[name].errors)}`);
    results[name].records.forEach((record, i) => { if (record.action === 'axe') t.diagnostic(`${run.labels[i]} ${record.result?.axe ? brief(record.result.axe) : JSON.stringify(record.error)}`); });
  }
  for (const sample of dark) t.diagnostic(`${sample.label} ${brief(sample.axe)} scroll ${sample.state.scrollWidth}/${sample.state.clientWidth}`);
  t.diagnostic(`requests ${JSON.stringify([...new Set(requests)])}`);

  const axeGates = (label, axe) => {
    assert.ok(axe.passes.length > 0, `${label}: axe ran and passed rules under the report CSP`);
    assert.deepEqual(axe.violations.map(rule => `${rule.id} ${rule.impact} ${JSON.stringify(rule.nodes.map(node => node.target))}`), [], `${label} violations`);
    // No allowlist: the baseline measured no incomplete result, so any incomplete needs its own triage.
    assert.deepEqual(axe.incomplete.map(rule => `${rule.id} ${JSON.stringify(rule.nodes.map(node => node.target))}`), [], `${label} incomplete`);
  };

  // R0 default CLI flow under the CSP: every action succeeds, spacing applies, Tab presses run.
  assert.equal(cliRun.code, 0, `${cliRun.stdout}${cliRun.stderr}`);
  assert.equal(defaultRun.status, 'collected', JSON.stringify(defaultRun.errors)); assert.deepEqual(defaultRun.errors, []);
  assert.deepEqual(defaultRun.executionPolicy.axeTags, tags);
  assert.equal(defaultRun.summary.successfulActions, defaultRun.summary.plannedActions);
  assert.ok(defaultRun.records.every(record => record.success), 'every default action succeeded');
  assert.equal(defaultRun.records.find(record => record.action === 'spacing').result.applied, true, 'text spacing applied under the CSP');
  assert.equal(defaultRun.records.filter(record => record.action === 'press').length, 8);
  for (const record of defaultRun.records.filter(row => row.action === 'axe')) axeGates('default single/1280/collapsed', record.result.axe);
  for (const record of defaultRun.records.filter(row => row.action === 'snapshot' && row.result.document.clientWidth <= 320)) {
    assert.ok(record.result.document.scrollWidth <= record.result.document.clientWidth, `default 320 px reflow ${record.evidenceId}`);
  }

  // R1-R3 production route health, then per-sample gates.
  let axeSamples = 0;
  for (const [name, run] of Object.entries(runs)) {
    const result = results[name];
    assert.equal(result.status, 'collected', `${name}: ${JSON.stringify(result.errors)}`); assert.deepEqual(result.errors, [], name);
    assert.deepEqual(result.executionPolicy.axeTags, tags, name);
    result.records.forEach(record => assert.equal(record.success, true, `${name} ${record.evidenceId} ${record.action}: ${JSON.stringify(record.error)}`));
    result.records.forEach((record, i) => {
      const label = run.labels[i];
      if (record.action === 'axe') {
        axeGates(`${name} ${label}`, record.result.axe); axeSamples++;
        // The axe sample ran on the same rendered state as the snapshot taken just before it.
        assert.equal(record.before.stateId, result.records[i - 1].after.stateId, `${label}: axe state matches its snapshot`);
      }
      if (record.action !== 'snapshot') return;
      const surface = `/${label.split('/').slice(0, -2).join('/')}.html`, { document: doc, nodes, truncation } = record.result;
      assert.equal(truncation.omittedVisibleElements, 0, `${label}: every visible element captured`);
      assert.equal(nodes[0].tag, 'body'); assert.equal(nodes[0].computed.backgroundColor, rgb(REPORT_TOKENS.light.bg), `${label}: light theme`);
      const details = nodes.filter(node => node.tag === 'details');
      assert.equal(details.length, (surfaces[surface].match(/<details[\s>]/g) ?? []).length, `${label}: every disclosure observed`);
      assert.ok(details.every(node => node.open === label.endsWith('/expanded')), `${label}: disclosures ${label.endsWith('/expanded') ? 'open' : 'closed'}`);
      if (label.includes('/320/')) {
        assert.ok(doc.clientWidth > 0 && doc.clientWidth <= 320, `${label}: clientWidth ${doc.clientWidth}`);
        assert.ok(doc.scrollWidth <= doc.clientWidth, `${label}: no horizontal overflow (${doc.scrollWidth} > ${doc.clientWidth})`);
      }
      const levels = nodes.filter(node => /^h[1-6]$/.test(node.tag)).map(node => Number(node.tag[1]));
      assert.deepEqual(headingProblems(levels), [], `${label}: rendered heading order ${levels.join(' ')}`);
    });
  }
  assert.equal(axeSamples, 11, 'single ×3, bounded index ×3, bounded detail ×3, MCP ×2');

  // Supplementary dark samples: real prefers-color-scheme:dark emulation took effect and the same gates hold.
  assert.equal(dark.length, 16);
  for (const { label, expanded, width, axe, state } of dark) {
    axeGates(label, axe);
    assert.equal(state.background, rgb(REPORT_TOKENS.dark.bg), `${label}: dark theme in effect`);
    assert.ok(state.open.every(open => open === expanded), `${label}: disclosure state`);
    if (width === 320) assert.ok(state.scrollWidth <= state.clientWidth, `${label}: no horizontal overflow (${state.scrollWidth} > ${state.clientWidth})`);
    assert.deepEqual(headingProblems(state.headings), [], `${label}: rendered heading order ${state.headings.join(' ')}`);
  }
  // Finding titles look the same on every surface, whatever their heading level.
  assert.deepEqual([...titleStyles.keys()], ['/single.html', '/bounded/findings-0001.html', '/mcp/page-1.html']);
  assert.equal(new Set([...titleStyles.values()].flat()).size, 1, JSON.stringify(Object.fromEntries(titleStyles)));

  // Offline: only the served report documents were requested from the loopback server.
  const allowed = new Set([...Object.keys(surfaces).map(surface => `GET ${surface}`), 'GET /favicon.ico']);
  assert.deepEqual(requests.filter(request => !allowed.has(request)), [], 'no other request');
  for (const surface of Object.keys(surfaces)) assert.ok(requests.includes(`GET ${surface}`), surface);
});

const ROOT_LANDMARKS = ['banner', 'main', 'contentinfo'];
const COMPARED_LANDMARKS = new Set([...ROOT_LANDMARKS, 'navigation']);
const LANDMARKS = new Set([...COMPARED_LANDMARKS, 'complementary', 'search', 'form', 'region']);
const PERMALINK_PREFIX = 'Link to this finding';

// Blink exposes the visually uppercased Contents label. Playwright can retain the source case.
const contentsName = name => name === 'CONTENTS' ? 'Contents' : name;
// Preserve the prefix and the full title. Blink can add a space at the boundary of the sr-only span.
const permalinkName = name => name.replace(/^Link to this finding\s+:/, `${PERMALINK_PREFIX}:`);

function cdpOutline(nodes) {
  const outline = { headings: [], links: [], landmarks: [] };
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const property = (node, key) => node.properties?.find(prop => prop.name === key)?.value?.value;
  function walk(node, within) {
    const role = node.role?.value, name = node.name?.value ?? '';
    let ancestry = within;
    if (!node.ignored) {
      if (role === 'heading') outline.headings.push({ name: contentsName(name), level: property(node, 'level'), within });
      if (role === 'link') outline.links.push({ name: permalinkName(name), url: property(node, 'url') ?? '' });
      if (LANDMARKS.has(role)) {
        outline.landmarks.push({ role, name: role === 'navigation' ? contentsName(name) : name, within });
        ancestry = [...within, role];
      }
    }
    // Chromium can retain ignored wrapper nodes around exposed descendants.
    for (const id of node.childIds ?? []) walk(byId.get(id), ancestry);
  }
  const root = nodes.find(node => !node.parentId);
  if (root) walk(root, []);
  return outline;
}

// The same outline shape as cdpOutline, read from Playwright's DOM-derived ARIA snapshot. The snapshot comes from
// Playwright's injected role and name computation over the engine's DOM and computed styles, not from a platform tree.
function snapshotOutline(snapshot, documentUrl) {
  const outline = { headings: [], links: [], landmarks: [] };
  function walk(nodes, within) {
    for (const node of nodes) {
      if (typeof node === 'string') continue;
      const { role, name = '', level, url, children = [] } = node;
      let ancestry = within;
      if (role === 'heading') outline.headings.push({ name: contentsName(name), level, within });
      if (role === 'link') outline.links.push({ name: permalinkName(name), url: url === undefined ? '' : new URL(url, documentUrl).href });
      if (LANDMARKS.has(role)) {
        outline.landmarks.push({ role, name: role === 'navigation' ? contentsName(name) : name, within });
        ancestry = [...within, role];
      }
      walk(children, ancestry);
    }
  }
  walk(snapshot, []);
  return outline;
}

function playwrightOutline(snapshot, documentUrl) {
  const { headings, links, landmarks } = snapshotOutline(snapshot, documentUrl);
  return {
    headings: headings.map(({ level, name }) => [level, name]),
    links: links.map(({ name, url }) => [name, url]),
    landmarks: landmarks.filter(({ role }) => COMPARED_LANDMARKS.has(role)).map(({ role, name }) => [role, role === 'navigation' ? name : '']),
  };
}

const CARD_IDS = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'];
const SINGLE_SC_IDS = ['1.1.1', '1.4.3', '1.4.10', '2.4.7', '4.1.2'];
const AX_EXPECTED = {
  '/single.html': { nav: ['Contents'], cards: ['f5', 'f2', 'f3', 'f4', 'f1', 'f6'], scPairs: SINGLE_SC_IDS },
  '/bounded/index.html': { nav: ['Contents'] },
  '/bounded/findings-0001.html': { nav: ['Contents', 'Report pages'], cards: CARD_IDS },
  '/mcp/page-1.html': { nav: ['Contents'], mcp: true },
};

function sameNameDifferentTargets(links) {
  const byName = new Map();
  for (const { name, url } of links) {
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(url);
  }
  return Object.fromEntries([...byName].filter(([, urls]) => new Set(urls).size > 1)
    .map(([name, urls]) => [name, urls.sort()]));
}

function axProblems({ outline, collisions, expected, documentUrl, domLevels, snapshot }) {
  const { headings, links, landmarks } = outline;
  const levels = headings.map(heading => heading.level);
  const { nav, cards = [], mcp = false, scPairs = [] } = expected;
  const problems = [];
  const check = (code, actual, wanted) => {
    if (!isDeepStrictEqual(actual, wanted)) {
      problems.push(`${code}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`);
    }
  };

  check('AX-H1', [levels[0], headings[0]?.name, levels.filter(level => level === 1).length], [1, 'Accessibility audit report', 1]);
  check('AX-H2', headingProblems(levels, { requireH1: false }), []);
  const findingHeadings = headings.flatMap(({ level, name }, index) => {
    if (!/^(?:Title f|Finding \d)/.test(name)) return [];
    const parent = headings.findLast((heading, prior) => prior < index && heading.level < level);
    return [[name, level, parent?.level, parent?.name.startsWith('SC ') ?? false]];
  });
  check('AX-H3', findingHeadings, mcp
    ? CARD_IDS.map((_, index) => [`Finding ${index + 1}`, 3, 2, false])
    : cards.map(id => [`Title ${id}`, 4, 3, true]));
  if (domLevels) check('AX-H4', levels, domLevels);

  for (const role of ROOT_LANDMARKS) {
    check(`AX-L1 ${role} ancestry`, landmarks.filter(item => item.role === role).map(item => item.within), [[]]);
  }
  check('AX-L2', landmarks.filter(item => item.role === 'navigation').map(item => item.name), nav);
  check('AX-L3 Contents headings', headings.filter(item => item.name === 'Contents').length, 1);
  const misplacedHeadings = headings.filter(({ level, name, within }) => {
    const landmark = level === 1 ? 'banner' : name === 'Contents' ? 'navigation' : 'main';
    return !within.includes(landmark);
  });
  check('AX-L3 heading ancestry', misplacedHeadings, []);

  check('AX-K1 unnamed link destinations', links.filter(({ name }) => !name.trim()).map(({ url }) => url), []);
  check('AX-K2', links.filter(({ name }) => name.startsWith(PERMALINK_PREFIX)).map(({ name, url }) => [name, url]),
    cards.map(id => [`${PERMALINK_PREFIX}: Title ${id}`, `${documentUrl}#f-${id}`]));
  // Each expected SC pair has one in-page group anchor and one external W3C reference for the same criterion.
  check('AX-K3', collisions, Object.fromEntries(scPairs.map(id => [
    `SC ${id}`, [`${documentUrl}#sc-${id}`, `https://www.w3.org/TR/WCAG22/#sc${id}`],
  ])));
  check('AX-K4', links[0], { name: 'Skip to report content', url: `${documentUrl}#main` });

  if (snapshot) {
    check('AX-X1 Playwright headings', snapshot.headings, headings.map(({ level, name }) => [level, name]));
    check('AX-X1 Playwright links', snapshot.links, links.map(({ name, url }) => [name, url]));
    check('AX-X1 Playwright landmarks', snapshot.landmarks, landmarks.filter(({ role }) => COMPARED_LANDMARKS.has(role))
      .map(({ role, name }) => [role, role === 'navigation' ? name : '']));
  }
  return problems;
}

// Playwright role queries (getByRole) for the same expectations, read from the live page rather than the snapshot.
async function roleProblems(page, expected) {
  const { nav, cards = [], mcp = false, scPairs = [] } = expected;
  const problems = [];
  const check = (code, actual, wanted) => {
    if (!isDeepStrictEqual(actual, wanted)) problems.push(`${code}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`);
  };
  const hrefs = locator => locator.evaluateAll(nodes => nodes.map(node => node.getAttribute('href')));
  const titleName = /^(?:Title f\d|Finding \d)$/;
  check('AX-R1 headings', [
    await page.getByRole('heading', { level: 1 }).count(),
    await page.getByRole('heading', { level: 1, name: 'Accessibility audit report', exact: true }).count(),
    await page.getByRole('heading', { level: mcp ? 3 : 4, name: titleName }).count(),
    await page.getByRole('heading', { name: titleName }).count(),
  ], [1, 1, mcp ? CARD_IDS.length : cards.length, mcp ? CARD_IDS.length : cards.length]);
  const landmarks = {};
  for (const role of ROOT_LANDMARKS) landmarks[role] = await page.getByRole(role).count();
  landmarks.navigation = [await page.getByRole('navigation').count()];
  for (const name of nav) landmarks.navigation.push(await page.getByRole('navigation', { name, exact: true }).count());
  check('AX-R2 landmarks', landmarks, { ...Object.fromEntries(ROOT_LANDMARKS.map(role => [role, 1])), navigation: [nav.length, ...nav.map(() => 1)] });
  const links = { skip: await hrefs(page.getByRole('link', { name: 'Skip to report content', exact: true })) };
  links.permalinks = await page.getByRole('link', { name: new RegExp(`^${PERMALINK_PREFIX}`) }).count();
  // As in permalinkName: Playwright, like Blink, can add a space at the boundary of the sr-only span.
  for (const id of cards) links[id] = await hrefs(page.getByRole('link', { name: new RegExp(`^${PERMALINK_PREFIX}\\s?: Title ${id}$`) }));
  for (const id of scPairs) links[`SC ${id}`] = (await hrefs(page.getByRole('link', { name: `SC ${id}`, exact: true }))).sort();
  check('AX-R3 links', links, {
    skip: ['#main'], permalinks: cards.length,
    ...Object.fromEntries(cards.map(id => [id, [`#f-${id}`]])),
    ...Object.fromEntries(scPairs.map(id => [`SC ${id}`, [`#sc-${id}`, `https://www.w3.org/TR/WCAG22/#sc${id}`]])),
  });
  return problems;
}

function replaceAxControl(html, pattern, replacement, count, label) {
  let hits = 0;
  const variant = html.replace(pattern, (...args) => {
    hits++;
    return replacement(...args);
  });
  assert.equal(hits, count, `${label}: number of mutation sites`);
  assert.notEqual(variant, html, `${label}: mutation changes the report bytes`);
  return variant;
}

function axControls(surfaces) {
  const single = '/single.html', mcp = '/mcp/page-1.html';
  const main = /<main id="main" tabindex="-1">/g;
  const mutateSingle = (pattern, replacement, count, label) => replaceAxControl(surfaces[single], pattern, replacement, count, label);
  return [
    { id: 'N1', surface: mcp, codes: ['AX-H2', 'AX-H3'], roleCodes: ['AX-R1'], html: replaceAxControl(surfaces[mcp],
      /<h3 class="f-title"([^>]*)>([^<]*)<\/h3>/g, (_, attrs, title) => `<h4 class="f-title"${attrs}>${title}</h4>`, 6, 'N1 MCP titles') },
    { id: 'N2', surface: single, codes: ['AX-K2', 'AX-K3'], roleCodes: ['AX-R3'], html: mutateSingle(
      /(Link to this finding)<span class="sr-only">: [^<]+<\/span>(<\/a><\/p>)/g, (_, prefix, closing) => prefix + closing, 6, 'N2 permalink titles') },
    { id: 'N3', surface: single, codes: ['AX-K1', 'AX-K4'], roleCodes: ['AX-R3'], html: mutateSingle(
      />Skip to report content<\/a>/g, () => '><span aria-hidden="true">Skip to report content</span></a>', 1, 'N3 skip link') },
    { id: 'N4', surface: single, codes: ['AX-L1', 'AX-L3'], roleCodes: ['AX-R2'], html: replaceAxControl(
      mutateSingle(main, () => '<div id="main" tabindex="-1">', 1, 'N4 main opening tag'), /<\/main>/g, () => '</div>', 1, 'N4 main closing tag') },
    { id: 'N5', surface: single, codes: ['AX-H2', 'AX-H4'], roleCodes: [], html: mutateSingle(
      main, tag => `${tag}<p role="heading" aria-level="6">Injected</p>`, 1, 'N5 ARIA heading') },
  ];
}

// Loopback server for the AX tests. Documents may be added after it starts (the negative controls).
async function serveDocuments(documents) {
  const requests = [];
  const server = http.createServer((request, response) => {
    if (!externalProbe(request)) requests.push(`${request.method} ${request.url}`);
    if (request.method !== 'GET' || !Object.hasOwn(documents, request.url)) {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(documents[request.url]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const close = async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  };
  return { base: `http://127.0.0.1:${server.address().port}`, requests, close };
}

function assertLoopbackRequests(t, requests, documents) {
  t.diagnostic(`requests ${JSON.stringify([...new Set(requests)].sort())}`);
  const allowed = new Set([...Object.keys(documents).map(pathname => `GET ${pathname}`), 'GET /favicon.ico']);
  assert.deepEqual(requests.filter(request => !allowed.has(request)), [], 'only loopback fixture requests');
  for (const pathname of Object.keys(documents)) assert.ok(requests.includes(`GET ${pathname}`), pathname);
}

test('Chromium accessibility tree: heading levels, landmarks and link names on every report surface, with negative controls', { timeout: 180_000 }, async t => {
  const { evidence } = await scratch(t);
  const { surfaces } = await renderSurfaces(evidence);
  const documents = { ...surfaces };

  const { base, requests, close } = await serveDocuments(documents);
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await close(); }
  });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
  const page = await context.newPage();
  await page.route(/.*/, route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());

  async function checkSample(sample) {
    const documentUrl = `${base}${sample.path}`;
    await page.goto(documentUrl);
    await page.locator('details').evaluateAll((nodes, open) => nodes.forEach(node => { node.open = open; }), sample.expanded);
    const cdp = await context.newCDPSession(page);
    let outline;
    try {
      const { nodes } = await cdp.send('Accessibility.getFullAXTree');
      outline = cdpOutline(nodes);
    } finally {
      await cdp.detach();
    }
    const domLevels = sample.expanded ? await page.locator('h1,h2,h3,h4,h5,h6').evaluateAll(nodes => nodes
      .filter(node => node.checkVisibility()).map(node => Number(node.tagName[1]))) : null;
    // AX-X1 compares two layers on the original expanded pages. The controls mutate the shared HTML,
    // so they test the Chromium assertions without requiring a deliberate Playwright/CDP disagreement.
    const snapshot = sample.expanded && !sample.id ? playwrightOutline(await page.locator('body').ariaSnapshotJSON(), documentUrl) : null;
    const collisions = sameNameDifferentTargets(outline.links);
    const problems = axProblems({ outline, collisions, expected: AX_EXPECTED[sample.surface], documentUrl, domLevels, snapshot });
    const label = `${sample.path} ${sample.expanded ? 'expanded' : 'collapsed'}`;
    const collisionTargets = Object.fromEntries(Object.entries(collisions)
      .map(([name, urls]) => [name, urls.map(url => url.startsWith(`${base}/`) ? url.slice(base.length) : url)]));
    const diagnostics = problems.map(problem => problem.replaceAll(base, ''));
    t.diagnostic(`${label} Chromium CDP ${browser.version()} headings ${JSON.stringify(outline.headings.map(({ level, name }) => `h${level} ${name}`))}`);
    t.diagnostic(`${label} Chromium CDP landmarks ${JSON.stringify(outline.landmarks)} links ${outline.links.length} AX-K3 ${JSON.stringify(collisionTargets)}`);
    const layers = snapshot ? 'Chromium CDP, DOM and Playwright ARIA' : domLevels ? 'Chromium CDP and DOM' : 'Chromium CDP';
    t.diagnostic(`${label} ${layers} assertion problems ${JSON.stringify(diagnostics)}`);
    const actualCodes = [...new Set(problems.map(problem => problem.split(/[ :]/, 1)[0]))].sort();
    assert.deepEqual(actualCodes, sample.codes, `${label}\n${problems.join('\n')}`);
  }

  assert.deepEqual(Object.keys(surfaces), Object.keys(AX_EXPECTED), 'all four report surfaces sampled');
  // Check the real output before building controls that assume valid report markup.
  for (const surface of Object.keys(surfaces)) {
    for (const expanded of [false, true]) {
      await checkSample({ surface, path: surface, expanded, codes: [] });
    }
  }
  const controls = axControls(surfaces);
  for (const control of controls) {
    const pathname = `/neg/${control.id}.html`;
    documents[pathname] = control.html;
    await checkSample({ ...control, path: pathname, expanded: true });
  }
  assert.deepEqual(headingProblems(headingLevels(controls.find(({ id }) => id === 'N5').html)), [], 'N5: source heading tags miss the injected ARIA heading');
  assertLoopbackRequests(t, requests, documents);
});

// The engine-independent part of the AX regression in Firefox and WebKit: the same expectations (AX-H, AX-L, AX-K)
// over Playwright's DOM-derived ARIA snapshot, plus getByRole queries (AX-R), on the same pages and controls.
// This reads no native Firefox or WebKit accessibility tree and operates no assistive technology.
test('Firefox and WebKit: DOM-derived ARIA snapshot and role queries on every report surface, with negative controls', { timeout: 180_000 }, async t => {
  const { evidence } = await scratch(t);
  const { surfaces } = await renderSurfaces(evidence);
  const controls = axControls(surfaces);
  const documents = { ...surfaces, ...Object.fromEntries(controls.map(control => [`/neg/${control.id}.html`, control.html])) };
  const { base, requests, close } = await serveDocuments(documents);
  t.after(close);
  assert.deepEqual(Object.keys(surfaces), Object.keys(AX_EXPECTED), 'all four report surfaces sampled');

  for (const engine of [firefox, webkit]) {
    await t.test(engine.name(), async t => {
      const started = performance.now(), firstRequest = requests.length;
      const browser = await engine.launch({ headless: true });
      t.after(() => browser.close());
      const engineName = `${engine.name()} ${browser.version()}`;
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
      const page = await context.newPage();
      await page.route(/.*/, route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());

      async function checkSample(sample) {
        const documentUrl = `${base}${sample.path}`;
        await page.goto(documentUrl);
        await page.locator('details').evaluateAll((nodes, open) => nodes.forEach(node => { node.open = open; }), sample.expanded);
        const outline = snapshotOutline(await page.locator('body').ariaSnapshotJSON(), documentUrl);
        const domLevels = sample.expanded ? await page.locator('h1,h2,h3,h4,h5,h6').evaluateAll(nodes => nodes
          .filter(node => node.checkVisibility()).map(node => Number(node.tagName[1]))) : null;
        const expected = AX_EXPECTED[sample.surface];
        const problems = [
          ...axProblems({ outline, collisions: sameNameDifferentTargets(outline.links), expected, documentUrl, domLevels }),
          ...await roleProblems(page, expected),
        ];
        const label = `${sample.path} ${sample.expanded ? 'expanded' : 'collapsed'}`;
        t.diagnostic(`${label} ${engineName} ARIA snapshot headings ${JSON.stringify(outline.headings.map(({ level, name }) => `h${level} ${name}`))}`);
        t.diagnostic(`${label} ${engineName} ARIA snapshot landmarks ${JSON.stringify(outline.landmarks)} links ${outline.links.length}`);
        t.diagnostic(`${label} ${engineName} assertion problems ${JSON.stringify(problems.map(problem => problem.replaceAll(base, '')))}`);
        const actualCodes = [...new Set(problems.map(problem => problem.split(/[ :]/, 1)[0]))].sort();
        assert.deepEqual(actualCodes, sample.codes, `${engineName} ${label}\n${problems.join('\n')}`);
      }

      for (const surface of Object.keys(surfaces)) {
        for (const expanded of [false, true]) await checkSample({ surface, path: surface, expanded, codes: [] });
      }
      for (const control of controls) {
        await checkSample({ ...control, path: `/neg/${control.id}.html`, expanded: true, codes: [...control.codes, ...control.roleCodes].sort() });
      }
      t.diagnostic(`${engineName} ${Object.keys(surfaces).length * 2 + controls.length} samples in ${Math.round(performance.now() - started)} ms`);
      assertLoopbackRequests(t, requests.slice(firstRequest), documents);
    });
  }
});
