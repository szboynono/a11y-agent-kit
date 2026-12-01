// Self-audit of the product's own report HTML: the single file, the bounded index and detail page, and the MCP page,
// served over loopback with their original CSP and checked by the production collectAudit route (WCAG axe tags),
// plus a supplementary direct AxeBuilder pass under real dark-mode emulation (the product has no theme option).
// Rule-based checks do not establish conformance; only Chromium is used and no assistive technology is operated.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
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
function headingProblems(levels) {
  const problems = [];
  if (levels[0] !== 1) problems.push(`first heading is h${levels[0]}`);
  if (levels.filter(level => level === 1).length !== 1) problems.push('not exactly one h1');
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
