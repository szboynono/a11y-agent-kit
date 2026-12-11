import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUDIT_TEXT_LIMIT, projectAuditRecord } from '../src/audit/projection.js';
import { createAuditDirectory, saveAuditRecord, verifyAuditArtifact } from '../src/audit/store.js';

// A generated, SVG-heavy record of several megabytes stands in for a retained
// natural-site record: original bytes stay unchanged while every node pages and
// selected fields are rebuilt exactly from bounded reads.
const sha = value => createHash('sha256').update(value).digest('hex');
const size = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const documentId = 'doc-svg';
const nodeId = number => `${documentId}:n${String(number).padStart(6, '0')}`;
const PATH_NODES = 1600;
const HUGE_PATH = 700;
const SPACED_TEXT = 1201;

function random(seed) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return state / 2 ** 32; };
}

function pathData(next, segments) {
  const point = () => `${(next() * 1000).toFixed(3)},${(next() * 1000).toFixed(3)}`;
  const parts = [`M${point()}`];
  for (let index = 0; index < segments; index++) {
    parts.push(index % 3 === 0 ? `C${point()} ${point()} ${point()}` : index % 3 === 1 ? `L${point()}` : `Q${point()} ${point()}`);
    if (index % 17 === 16) parts.push('\n    ');
  }
  return `${parts.join(' ')} Z`;
}

const words = ['Café', 'naïve', 'façade', 'Ångström', 'smörgåsbord', 'Zürich', 'crème brûlée', 'São Paulo', 'Łódź', 'Ελληνικά', '🎨', '🖌️', '👩🏽‍🎨', '🌍', '☕️'];
function spacedText(next, length) {
  let text = '';
  while (text.length < length) {
    const gap = ['  ', '   ', '\n', '\n\n  ', '\t ', ' '][Math.floor(next() * 6)];
    text += `${words[Math.floor(next() * words.length)]}${gap}`;
  }
  return `  ${text}  `;
}

function svgNode(index, next) {
  const root = index === 0, textual = index % 5 === 1;
  const tag = root ? 'svg' : textual ? 'text' : 'path';
  const text = root ? '' : textual ? spacedText(next, index === SPACED_TEXT ? 160 : 60) : '';
  const attributes = root ? { viewBox: '0 0 1000 1000', role: 'img', 'aria-label': 'Généré: carte des régions 🌍' }
    : textual ? { x: String(index % 1000), y: String((index * 7) % 1000), 'xml:space': 'preserve' }
      : { d: pathData(next, index === HUGE_PATH ? 6000 : 40), fill: `#${(index * 2654435761 >>> 8).toString(16).padStart(6, '0').slice(0, 6)}`, 'aria-hidden': 'true' };
  return { nodeId: nodeId(index), documentId, ...(root ? {} : { parentNodeId: nodeId(0) }),
    selector: root ? 'svg#map' : `svg#map > ${tag}:nth-child(${index})`, tag, attributes, attributesTruncated: [],
    text, textLength: text.length, textTruncated: false, labelText: '', labelTextTruncated: false,
    rect: { x: index % 1000, y: Math.floor(index / 1000), width: 10.5, height: 10.25 },
    computed: { color: 'rgb(17, 17, 17)', backgroundColor: 'rgba(0, 0, 0, 0)', whiteSpace: textual ? 'pre-wrap' : 'normal' },
    focused: root, focusVisible: root };
}

function generate() {
  const next = random(0x5eed);
  const nodes = Array.from({ length: PATH_NODES }, (_, index) => svgNode(index, next));
  const paragraph = { nodeId: `${documentId}:p-representative`, documentId, selector: 'main > p:nth-of-type(1)', tag: 'p',
    attributes: { lang: 'fr' }, attributesTruncated: [], text: spacedText(next, 400), textTruncated: false,
    rect: { x: 8, y: 1200, width: 304, height: 96 }, lineHeight: 1.5, letterSpacing: 0.12, wordSpacing: 0.16, marginBlockEnd: 2 };
  paragraph.textLength = paragraph.text.length;
  const spacing = { requested: true, applied: true, requestedCss: '*{line-height:1.5!important;letter-spacing:.12em!important;word-spacing:.16em!important}p{margin-block-end:2em!important}',
    cssSha256: sha('generated-spacing-css'), checkedElements: PATH_NODES, uncheckedElements: 0,
    lineHeight: 1.5, letterSpacing: 0.12, wordSpacing: 0.16, marginBlockEnd: 2, representativeParagraph: paragraph };
  const state = stateId => ({ documentId, stateId, active: structuredClone(nodes[0]), controls: [], controlsTotal: 0, controlsTruncated: 0,
    viewport: { width: 390, height: 844 }, scroll: { x: 0, y: 0 }, spacing: structuredClone(spacing),
    truncation: { capturedElements: PATH_NODES + 1, omittedVisibleElements: 0, unobservedScope: ['child-frame DOM'] } });
  const visibleText = spacedText(next, 180_000);
  const ariaSnapshot = nodes.slice(0, 400).map(node => `- ${node.tag === 'text' ? `text: "${node.text.replace(/\s+/g, ' ').trim()}"` : `${node.tag} "${node.nodeId}"`}`).join('\n    ');
  return { runId: randomUUID(), success: true,
    before: state('generated-before'), after: state('generated-after'),
    result: { nodes, visibleText, visibleTextLength: visibleText.length, visibleTextTruncated: false, ariaSnapshot,
      truncation: { capturedElements: PATH_NODES + 1, omittedVisibleElements: 0, unobservedScope: ['child-frame DOM'] } } };
}

async function storedRecord(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'a11y-large-record-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const generated = generate();
  const directory = await createAuditDirectory(root, generated.runId);
  const { success, ...observation } = structuredClone(generated);
  const saved = await saveAuditRecord(directory, 'ev-0001', { action: 'snapshot' }, { success, ...observation });
  const bytes = await verifyAuditArtifact(saved.json, directory);
  assert.ok(bytes.length > 3_000_000, `stored record is ${bytes.length} bytes`);
  // What the agent reads back: the parsed original body plus its JSON descriptor.
  const record = { ...JSON.parse(bytes.toString('utf8')), json: saved.json };
  return { generated, directory, saved, record, fileSha256: sha(bytes) };
}

// The stored serialization of the record object the projection reads, as the store wrote it.
const storedSerialization = record => { const { json: _json, ...body } = record; return `${JSON.stringify(body, null, 2)}\n`; };

async function assertOriginalUnchanged({ directory, saved, record, fileSha256 }) {
  const bytes = await verifyAuditArtifact(saved.json, directory);
  assert.equal(sha(bytes), fileSha256);
  assert.equal(sha(await fs.readFile(saved.json.path)), saved.json.sha256);
  assert.equal(sha(storedSerialization(record)), saved.json.sha256, 'the original record object changed while it was read');
}

function checked(value) {
  assert.ok(size(value) <= AUDIT_TEXT_LIMIT, `response was ${size(value)} UTF-8 bytes`);
  return value;
}

/** Follows a field read to completion; returns the exact joined JSON text. */
function readField(record, options) {
  const { offset: _offset, ...query } = options;
  let cursor, text = '', offset = options.offset ?? 0, digest, pages = 0, last;
  do {
    const page = checked(projectAuditRecord(record, cursor ? { ...query, cursor } : options));
    assert.equal(page.success, true, JSON.stringify(page).slice(0, 400));
    assert.equal(page.offset, offset);
    if (digest) assert.equal(page.fieldSha256, digest);
    digest = page.fieldSha256;
    text += page.data;
    offset = page.nextOffset;
    cursor = page.pagination.nextCursor;
    assert.equal(page.pagination.complete, !cursor);
    last = page; pages++;
    assert.ok(pages < 500, 'field chunks must make progress');
  } while (cursor);
  assert.equal(last.pagination.complete, true);
  assert.equal(offset, last.totalCodeUnits);
  if (!options.offset) {
    assert.equal(sha(text), digest);
    assert.equal(Buffer.byteLength(text, 'utf8'), last.fieldBytes);
  }
  return { text, pages };
}

const sameBytes = (actual, expected, label) => assert.ok(Buffer.from(actual, 'utf8').equals(Buffer.from(expected, 'utf8')), `${label} differs from the generated source`);

test('every node of a multi-megabyte generated SVG record pages completely, uniquely and in order without changing the original bytes', async t => {
  const stored = await storedRecord(t), { generated, record } = stored;
  const byId = new Map(generated.result.nodes.map(node => [node.nodeId, node]));
  const paragraph = generated.after.spacing.representativeParagraph;
  // Index order: before.active (node 0), the representative paragraph, then the remaining result nodes.
  const expected = [nodeId(0), paragraph.nodeId, ...generated.result.nodes.slice(1).map(node => node.nodeId)];
  const seen = [];
  let cursor, pages = 0, last;
  do {
    const page = checked(projectAuditRecord(record, { view: 'nodes', fields: ['tag', 'text', 'attributes', 'parentNodeId'], limit: 200, ...(cursor ? { cursor } : {}) }));
    assert.equal(page.success, true, JSON.stringify(page).slice(0, 400));
    assert.equal(page.pagination.total, expected.length);
    assert.equal(page.pagination.offset, seen.length);
    assert.equal(page.pagination.returned, page.nodes.length);
    assert.ok(page.nodes.length > 0);
    for (const row of page.nodes) {
      seen.push(row.nodeId);
      assert.equal(row.documentId, documentId);
      const source = row.nodeId === paragraph.nodeId ? paragraph : byId.get(row.nodeId);
      const fields = row.occurrences.at(-1).fields;
      assert.equal(fields.tag, source.tag);
      // Inline text keeps every space, newline, tab and multibyte character.
      // Every generated text fits the inline limit, so a deferred handle here would be a regression.
      assert.equal(typeof fields.text, 'string', `text of ${row.nodeId} was deferred`);
      sameBytes(fields.text, source.text, `text of ${row.nodeId}`);
      assert.equal(fields.parentNodeId, source.parentNodeId, `parent of ${row.nodeId}`);
      if (source.attributes.d) assert.equal(fields.attributes.deferred, true);
    }
    cursor = page.pagination.nextCursor; last = page; pages++;
    assert.equal(page.pagination.complete, !cursor);
    assert.ok(pages < 500, 'node pages must make progress');
  } while (cursor);
  assert.equal(last.pagination.complete, true);
  assert.ok(pages > 5, `only ${pages} pages`);
  assert.equal(new Set(seen).size, seen.length);
  assert.deepEqual(seen, expected);
  await assertOriginalUnchanged(stored);
});

test('selected nodes, an oversized path, snapshot text and spacing are rebuilt byte for byte from bounded reads', async t => {
  const stored = await storedRecord(t), { generated, record, saved } = stored;
  const nodes = generated.result.nodes, huge = nodes[HUGE_PATH], spaced = nodes[SPACED_TEXT];
  const occurrence = index => ({ source: `/result/nodes/${index}`, stateId: generated.after.stateId, documentId });

  // A path attribute larger than one read, continued via cursor.
  assert.ok(size(huge.attributes) > AUDIT_TEXT_LIMIT * 2);
  const attributes = readField(record, { view: 'field', nodeId: huge.nodeId, field: 'attributes' });
  assert.ok(attributes.pages > 2, `${attributes.pages} attribute pages`);
  sameBytes(attributes.text, JSON.stringify([{ ...occurrence(HUGE_PATH), present: true, value: huge.attributes }]), 'huge path attributes');
  sameBytes(JSON.parse(attributes.text)[0].value.d, huge.attributes.d, 'huge path d');

  // Whole nodes, including whitespace-sensitive multibyte text.
  for (const index of [1, SPACED_TEXT, HUGE_PATH, PATH_NODES - 1]) {
    const whole = readField(record, { view: 'field', nodeId: nodeId(index), field: '$node' });
    sameBytes(whole.text, JSON.stringify([{ ...occurrence(index), value: nodes[index] }]), `node ${index}`);
  }
  const text = readField(record, { view: 'field', nodeId: spaced.nodeId, field: 'text' });
  assert.match(spaced.text, / {2}|\n/);
  sameBytes(JSON.parse(text.text)[0].value, spaced.text, 'spaced text');

  // Snapshot text across several reads, then the same bytes again from explicit offsets.
  const visible = readField(record, { view: 'field', field: '/result/visibleText' });
  assert.ok(visible.pages > 2, `${visible.pages} visible text pages`);
  const visibleJson = JSON.stringify(generated.result.visibleText);
  sameBytes(visible.text, visibleJson, 'visible text');
  const middle = visibleJson.indexOf('  ', visibleJson.length >> 1);
  const tail = readField(record, { view: 'field', field: '/result/visibleText', offset: middle });
  sameBytes(tail.text, visibleJson.slice(middle), 'visible text from an explicit offset');
  assert.ok(middle > 0); assert.ok(tail.pages > 1, `${tail.pages} pages from the offset`);
  const one = checked(projectAuditRecord(record, { view: 'field', field: '/result/visibleText', offset: middle }));
  assert.equal(one.success, true); assert.equal(one.offset, middle); assert.ok(one.nextOffset > middle);
  assert.equal(one.pagination.complete, false); assert.equal(one.data.length, one.nextOffset - middle);
  sameBytes(one.data, visibleJson.slice(middle, one.nextOffset), 'one explicit-offset read');
  sameBytes(readField(record, { view: 'field', field: '/result/ariaSnapshot' }).text, JSON.stringify(generated.result.ariaSnapshot), 'aria snapshot');

  // Spacing, with its whitespace-sensitive representative paragraph, before and after.
  for (const part of ['before', 'after']) sameBytes(readField(record, { view: 'field', field: `/${part}/spacing` }).text, JSON.stringify(generated[part].spacing), `${part} spacing`);
  const paragraph = readField(record, { view: 'field', nodeId: generated.after.spacing.representativeParagraph.nodeId, field: 'text' });
  const paragraphValues = JSON.parse(paragraph.text);
  assert.equal(paragraphValues.length, 2, 'the paragraph occurs in before and after spacing');
  for (const value of paragraphValues) sameBytes(value.value, generated.after.spacing.representativeParagraph.text, 'paragraph text');

  assert.equal(record.json.sha256, saved.json.sha256);
  await assertOriginalUnchanged(stored);
});
