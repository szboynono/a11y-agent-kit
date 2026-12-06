import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const guard = join(root, 'scripts/verify-public-paths.mjs');
const skillPath = 'skills/a11y-audit/SKILL.md';
const publicAssets = [
  '.claude-plugin/plugin.json',
  'commands/a11y-audit.md',
  skillPath,
  'skills/a11y-fix-loop/SKILL.md',
  ...['actions', 'blob-content', 'collect-and-explore', 'evidence-policy-v2', 'record-retrieval',
    'session-start', 'state-readiness', 'submission-and-review']
    .map(name => `skills/a11y-audit/references/${name}.md`),
];
const fixtureText = 'synthetic fixture content';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'a11y-public-path-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.GIT_CONFIG_GLOBAL = join(cwd, 'empty-git-config');
  env.GIT_CONFIG_NOSYSTEM = '1';
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Path gate test', '-c', 'user.email=path-gate@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/hooks', ...args,
  ], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (pathname, contents = fixtureText) => {
    const target = join(cwd, pathname);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--template=', '--object-format=sha1', '--initial-branch=main');
  for (const pathname of publicAssets) {
    mkdirSync(dirname(join(cwd, pathname)), { recursive: true });
    copyFileSync(join(root, pathname), join(cwd, pathname));
  }
  const base = commit('Add public assets');
  const check = (...revisions) => spawnSync(process.execPath, [guard, ...revisions], { cwd, env, encoding: 'utf8' });
  return { cwd, base, check, commit, git, write };
}

function passed(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function rejected(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(!result.stderr.includes(fixtureText));
  return result.stderr;
}

test('accepts the exact public assets and ordinary committed runtime, docs and tests', t => {
  const { base, check, commit, write } = fixture(t);
  write('src/runtime.js');
  write('docs/Git paths with a\nnewline and a\ttab.md');
  write('examples/codex-cli.md');
  write('examples/codex-mcp.md');
  write('test/behavior.test.js');
  const head = commit('Add ordinary project paths');
  assert.deepEqual(passed(check(head)), { status: 'verified', head, scope: 'tree' });
  assert.deepEqual(passed(check(base, head)), { status: 'verified', head, base, scope: 'tree-and-history' });
});

test('checks the requested committed tree regardless of staged, ignored and untracked files', t => {
  const { base, check, git, write } = fixture(t);
  write('nested/AGENTS.md');
  git('add', '--', 'nested/AGENTS.md');
  write('.git/info/exclude', '/.project-memory/\n');
  write('.project-memory/local-evaluation.md');
  write('CLAUDE.md');
  assert.deepEqual(passed(check(base, base)), { status: 'verified', head: base, base, scope: 'tree-and-history' });
});

test('rejects moved and case-variant instruction, config and private paths', t => {
  const { check, commit, write } = fixture(t);
  const paths = [
    'docs/nested/AgEnTs.Md',
    'docs/AGENTS',
    'docs/AGENTS.mdx',
    'docs/.windsurfrules',
    'docs/.clinerules',
    'docs/.roo/rules/example.md',
    'docs/.kiro/steering/example.md',
    'docs/.t3/config.json',
    'docs/.orca/config.json',
    'docs/.vscode/mcp.json',
    'test/fixture/agents.override.MD',
    'test/fixture\nwith\ttabs/cLaUdElOcAl.Md',
    'docs/GeMiNi.md',
    'docs/.GeMiNiIgNoRe',
    'docs/Codex.MD',
    'test/.CoDeX/config.toml',
    'test/AiDeR.CoNf.YmL',
    'test/.aiderignore',
    'test/.CuRsOr/RULES/notes.md',
    'test/.CuRsOrRuLeS',
    'docs/checklist.Instructions.MD',
    'test/.McP.JsOn',
    'test/.PrOjEcT-MeMoRy/notes.md',
    'docs/privATE-skILLS/renamed.md',
    'docs/moved/SKILL.md',
    'docs/moved/SkIlLs/a11y-audit/references/actions.md',
    'docs/moved/.claude-plugin/plugin.json',
    'skills/A11Y-AUDIT-extra/references/actions.md',
    'skills/a11y-audit/references/extra.md',
    'skills/a11y-fix-loop/extra.md',
    'commands/a11y-audit-copy.md',
  ];
  for (const pathname of paths) write(pathname);
  const head = commit('Add prohibited paths');
  const stderr = rejected(check(head));
  for (const pathname of paths) {
    assert.ok(stderr.includes(`Candidate tree: forbidden path ${JSON.stringify(pathname)}\n`), pathname);
  }
});

test('rejects a changed blob, changed mode or missing asset at an approved public path', t => {
  const { cwd, base, check, commit, git, write } = fixture(t);
  write(skillPath);
  const changed = commit('Replace the public skill blob');
  assert.ok(rejected(check(changed)).includes(`locked public asset changed at "${skillPath}"`));
  copyFileSync(join(root, skillPath), join(cwd, skillPath));
  const restored = commit('Restore the public skill blob');
  passed(check(restored));
  const stderr = rejected(check(base, restored));
  assert.ok(stderr.includes(`Candidate history: locked public asset changed at "${skillPath}"`));
  git('update-index', '--chmod=+x', '--', skillPath);
  git('commit', '--quiet', '-m', 'Change the public skill mode');
  assert.ok(rejected(check('HEAD')).includes(`locked public asset changed at "${skillPath}"`));
  rmSync(join(cwd, skillPath));
  const removed = commit('Remove the public skill');
  assert.ok(rejected(check(removed)).includes(`locked public asset missing at "${skillPath}"`));
});

test('accepts an approved asset update from its baseline blob', t => {
  const { cwd, base, commit, git, write } = fixture(t);
  const oldBlob = git('rev-parse', `${base}:${skillPath}`);
  write(skillPath);
  const head = commit('Update a public skill');
  const newBlob = git('rev-parse', `${head}:${skillPath}`);
  const updatedGuard = readFileSync(guard, 'utf8').replace(oldBlob, newBlob);
  const guardPath = 'reviewed-guard.mjs';
  write(guardPath, updatedGuard);
  passed(spawnSync(process.execPath, [guardPath, base, head], { cwd, encoding: 'utf8' }));
});

test('rejects compatibility spellings and submodules at ordinary paths', t => {
  const { check, commit, git, write } = fixture(t);
  write('docs/AGENT\u017f.md');
  write('docs/s\u212aills/notes.md');
  const head = commit('Add compatibility spellings');
  assert.match(rejected(check(head)), /forbidden path .*AGENT/);
  assert.match(rejected(check(head)), /forbidden path .*ills/);
  git('update-index', '--add', '--cacheinfo', `160000,${head},vendor/example`);
  git('commit', '--quiet', '-m', 'Add a submodule');
  assert.match(rejected(check('HEAD')), /submodule at "vendor\/example"/);
});

test('checks the old path of a rename and follows history from both sides of a merge', t => {
  const { cwd, base, check, commit, git, write } = fixture(t);
  git('checkout', '-b', 'side');
  const privatePath = 'docs/AgEnTs.md';
  write(privatePath);
  const beforeMove = commit('Add an instruction path');
  renameSync(join(cwd, privatePath), join(cwd, 'docs/notes.md'));
  const moved = commit('Move the instruction to an ordinary path');
  passed(check(moved));
  assert.ok(rejected(check(beforeMove, moved)).includes(`Base-to-head changes: forbidden path "${privatePath}"`));
  git('checkout', 'main');
  write('main.js');
  commit('Change the main branch');
  git('merge', '--no-ff', '--no-edit', 'side');
  const merged = git('rev-parse', 'HEAD');
  passed(check(merged));
  assert.ok(rejected(check(base, merged)).includes(`Candidate history: forbidden path "${privatePath}"`));
});

test('rejects unavailable revisions and requires complete history only for range checks', t => {
  const { base, check, write } = fixture(t);
  assert.match(rejected(check('missing-head')), /Cannot resolve the head revision/);
  assert.match(rejected(check('missing-base', base)), /Cannot resolve the base revision/);
  write('.git/shallow', `${base}\n`);
  passed(check(base));
  assert.match(rejected(check(base, base)), /Complete Git history is required/);
});

test('CI checks the event checkout range before installing dependencies or browsers', () => {
  const workflow = readFileSync(join(root, '.github/workflows/verify.yml'), 'utf8');
  assert.match(workflow, /^on:\n  pull_request:\n  push:\n    branches: \[main\]$/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /uses: actions\/checkout@[^\n]+\n        with:\n          persist-credentials: false/);
  assert.match(workflow, /uses: actions\/setup-node@[^\n]+\n        with:\n          node-version: '22'\n          package-manager-cache: false/);
  assert.match(workflow, /persist-credentials: false\n          fetch-depth: 0/);
  assert.ok(workflow.includes('BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}'));
  const check = workflow.indexOf('        run: node scripts/verify-public-paths.mjs "$BASE_SHA" "$GITHUB_SHA"\n');
  assert.ok(check > workflow.indexOf('uses: actions/setup-node@'));
  assert.ok(check < workflow.indexOf('      - run: npm ci\n'));
  assert.ok(check < workflow.indexOf('      - run: ./node_modules/.bin/playwright install'));
});
