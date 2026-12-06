import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { auditAgentManifestSchema, auditAgentRequestSchema } from '../src/audit/agent.js';
import { auditActionSchema, auditManifestSchema } from '../src/audit/schema.js';
import { manifestSchema } from '../src/schema.js';

const readExample = name => readFile(new URL(`../examples/${name}`, import.meta.url), 'utf8');

function check(schema, value, location) {
  const result = schema.safeParse(value);
  assert.ok(result.success, result.error && `${location}\n${result.error.message}`);
}

function fences(markdown, language) {
  const blocks = [...markdown.matchAll(/^```(jsonl?)\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)]
    .filter(([, tag]) => tag === language)
    .map(([, , body]) => body.trim());
  assert.ok(blocks.length, `Expected a ${language} example`);
  return blocks;
}

for (const [name, schemas] of [
  ['manifest.json', [manifestSchema]],
  ['audit-manifest.json', [auditManifestSchema]],
  ['audit-manifest-remote.json', [auditManifestSchema, auditAgentManifestSchema]],
  ['audit-agent-manifest.json', [auditAgentManifestSchema]],
]) {
  test(`${name} satisfies its manifest schemas`, async () => {
    const value = JSON.parse(await readExample(name));
    for (const schema of schemas) check(schema, value, name);
  });
}

for (const name of ['first-use.md', 'remote-site.md', 'byoa-audit.md']) {
  test(`${name} contains valid audit manifests`, async () => {
    const markdown = await readExample(name);
    const section = name === 'byoa-audit.md'
      ? markdown.split(/^## /m).find(part => /^Prepare the local target\r?\n/.test(part))
      : markdown;
    assert.ok(section, `${name}: missing manifest section`);
    for (const body of fences(section, 'json')) {
      const value = JSON.parse(body);
      check(auditManifestSchema, value, name);
      check(auditAgentManifestSchema, value, name);
    }
  });
}

test('BYOA JSONL requests satisfy the request schema with an acknowledged digest', async () => {
  const name = 'byoa-audit.md';
  const requests = fences(await readExample(name), 'jsonl')
    .flatMap(block => block.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)));
  const placeholder = 'sha256:REPLACE_WITH_ACKNOWLEDGED_DIGEST';
  const templates = requests.filter(request => request?.tool === 'submit' && request.checkpointDigest === placeholder);
  assert.equal(templates.length, 1, `${name}: expected one submit template with the documented placeholder`);
  for (const [index, request] of requests.entries()) {
    const location = `${name}: JSONL request ${index + 1}`;
    if (request === templates[0]) {
      const wire = auditAgentRequestSchema.safeParse(request);
      assert.equal(wire.success, false, `${location}: placeholder must fail on the wire`);
      assert.deepEqual(wire.error.issues.map(issue => issue.path), [['checkpointDigest']], location);
      check(auditAgentRequestSchema, { ...request, checkpointDigest: `sha256:${'a'.repeat(64)}` }, location);
    } else {
      check(auditAgentRequestSchema, request, location);
    }
  }
});

for (const [name, schema] of [
  ['audit-agent-smoke.jsonl', auditAgentRequestSchema],
  ['audit-live.jsonl', auditActionSchema],
]) {
  test(`${name} contains valid payloads before the CLI finish command`, async () => {
    const lines = (await readExample(name)).trim().split(/\r?\n/);
    // Finish is a terminal CLI command. Only the preceding payloads use the schema.
    assert.deepEqual(JSON.parse(lines.pop()), { command: 'finish' }, name);
    assert.ok(lines.length, `${name}: expected at least one payload`);
    for (const [index, line] of lines.entries()) check(schema, JSON.parse(line), `${name}:${index + 1}`);
  });
}
