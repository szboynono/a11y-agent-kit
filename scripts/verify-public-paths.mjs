import { execFileSync } from 'node:child_process';

// Intentional public assets. Updating one requires reviewing the exact path, mode and Git blob here.
const publicBlobs = new Map([
  ['.claude-plugin/plugin.json', '8a4f91bb778c573db3d4164bacf78a8971efb82d'],
  ['commands/a11y-audit.md', '8dd1be8ec6dd8200d238621f864e31bfdfba70f5'],
  ['skills/a11y-audit/SKILL.md', '3f365485106f53ba40cf90d7793e9f29e71a6bbc'],
  ['skills/a11y-audit/references/actions.md', '2fd2c53cbe476aca6448589a8fe884e141259cc8'],
  ['skills/a11y-audit/references/blob-content.md', '7c2de8c321e5d12b5680a1861c8169c9119f2156'],
  ['skills/a11y-audit/references/collect-and-explore.md', 'dcef7dc17fb59cd13d4878f070f1afbe51885fdf'],
  ['skills/a11y-audit/references/evidence-policy-v2.md', 'b3d5868a94a3d3ae2da5e01fcaf298ce1723dcbe'],
  ['skills/a11y-audit/references/record-retrieval.md', '96a30da4e4a72a0015bf0e99317318d988ccdb7f'],
  ['skills/a11y-audit/references/session-start.md', '5945210e0cf07449ded6e5c66488a78ebf51279e'],
  ['skills/a11y-audit/references/state-readiness.md', '3fca3ddf887fb2d3eab6fde6081b9b2bf981edbc'],
  ['skills/a11y-audit/references/submission-and-review.md', '49c632d3ffeb9ef05bd4dc901388f5970cb76aee'],
  ['skills/a11y-fix-loop/SKILL.md', '356b10f9c65418eedbec47157988c9dc47026fef'],
]);
const publicDirectories = new Set();
for (const pathname of publicBlobs.keys()) {
  for (let slash = pathname.indexOf('/'); slash !== -1; slash = pathname.indexOf('/', slash + 1)) {
    publicDirectories.add(pathname.slice(0, slash));
  }
}

const protectedComponents = [
  /^\.(?:agent|agents|aider|claude|claude-plugin|codex|cursor|gemini|skills|t3|orca|roo|kiro)$/,
  /^(?:agents|agent|\.windsurfrules|\.clinerules)$/,
  /^(?:commands|skills|\.?project[-_.]memory|private[-_.]skills|skills[-_.]private)$/,
  /^(?:agents(?:[._-].*)?|claude.*|conventions)\.mdx?(?:[.~].*)?$/,
  /^(?:aider|codex|cursor|gemini|skill)(?:[._-](?:local|override|rules|instructions|conventions|config|settings))*\.md(?:[.~].*)?$/,
  /^(?:\.aider[._-].*|\.aiderignore|aider\.conf\.ya?ml|\.geminiignore|\.mcp\.json)$/,
  /^(?:\.?cursorrules|\.cursor(?:indexing)?ignore|copilot-instructions\.md|.+\.(?:agent\.md|instructions\.md|prompt\.md|mdc))$/,
];
const objectId = '(?:[0-9a-f]{40}|[0-9a-f]{64})';
const treeEntry = new RegExp(`^([0-7]{6}) (?:blob|tree|commit) (${objectId})$`);
const changeEntry = new RegExp(`^:([0-7]{6}) ([0-7]{6}) (${objectId}) (${objectId}) [ADMT]$`);
const rawDiff = [
  '--raw', '-r', '-t', '-z', '--no-abbrev', '--no-renames', '--no-relative',
  '--no-ext-diff', '--ignore-submodules=none', '--no-color',
];

function git(failure, ...args) {
  try {
    return execFileSync('git', ['--no-replace-objects', '--no-lazy-fetch', ...args], {
      // Keep Git's path bytes intact so only NUL can delimit path records.
      encoding: 'latin1',
      env: { ...process.env, GIT_GRAFT_FILE: '' },
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new Error(failure);
  }
}

function resolveCommit(revision, label) {
  return git(`Cannot resolve the ${label} revision to an available commit.`,
    'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).trim();
}

function nulRecords(output) {
  if (!output) return [];
  if (!output.endsWith('\0')) throw new Error('Git returned incomplete path records.');
  return output.slice(0, -1).split('\0');
}

function describePath(pathname) {
  return JSON.stringify(pathname).replace(/[\x7f-\xff]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function checkEntry(issues, scope, pathname, mode, oid, baseBlobs) {
  const locked = publicBlobs.get(pathname);
  if (locked) {
    if (mode !== '100644' || (oid !== locked && oid !== baseBlobs?.get(pathname))) {
      issues.add(`${scope}: locked public asset changed at ${describePath(pathname)}`);
    }
    return;
  }
  if (mode === '040000' && publicDirectories.has(pathname)) return;

  const name = Buffer.from(pathname, 'latin1').toString('utf8').normalize('NFKC');
  const parts = name.split(/[\\/]/).map(part => part.toLowerCase().replace(/[ .]+$/, ''));
  if (mode === '160000') {
    issues.add(`${scope}: submodule at ${describePath(pathname)}`);
  } else if (parts.some(part => protectedComponents.some(pattern => pattern.test(part))) ||
    parts.slice(-2).join('/') === '.vscode/mcp.json') {
    issues.add(`${scope}: forbidden path ${describePath(pathname)}`);
  }
}

function checkTree(issues, head) {
  const seen = new Set();
  const output = git('Cannot read the candidate Git tree.', 'ls-tree', '--full-tree', '-r', '-t', '-z', head);
  for (const record of nulRecords(output)) {
    const separator = record.indexOf('\t');
    const pathname = record.slice(separator + 1);
    const entry = treeEntry.exec(record.slice(0, separator));
    if (separator < 0 || !pathname || !entry) throw new Error('Unexpected Git tree record.');
    const [, mode, oid] = entry;
    checkEntry(issues, 'Candidate tree', pathname, mode, oid);
    if (publicBlobs.has(pathname)) seen.add(pathname);
  }
  for (const pathname of publicBlobs.keys()) {
    if (!seen.has(pathname)) issues.add(`Candidate tree: locked public asset missing at ${describePath(pathname)}`);
  }
}

// Allow only the reviewed baseline and current blobs in history; the candidate tree still requires the current blob.
function readBaseBlobs(base) {
  const blobs = new Map();
  const output = git('Cannot read the baseline public assets.', 'ls-tree', '-r', '-z', base, '--', ...publicBlobs.keys());
  for (const record of nulRecords(output)) {
    const separator = record.indexOf('\t');
    const entry = treeEntry.exec(record.slice(0, separator));
    if (entry?.[1] === '100644') blobs.set(record.slice(separator + 1), entry[2]);
  }
  return blobs;
}

function checkChanges(issues, scope, output, baseBlobs) {
  const records = nulRecords(output);
  for (let index = 0; index < records.length; index += 2) {
    const entry = changeEntry.exec(records[index]);
    const pathname = records[index + 1];
    if (!entry || !pathname) throw new Error('Unexpected Git change record.');
    const [, oldMode, newMode, oldOid, newOid] = entry;
    // Disabling rename detection exposes both sides of a move as separate paths.
    if (oldMode !== '000000') checkEntry(issues, scope, pathname, oldMode, oldOid, baseBlobs);
    if (newMode !== '000000') checkEntry(issues, scope, pathname, newMode, newOid, baseBlobs);
  }
}

function main(args) {
  if (args.length < 1 || args.length > 2 || args.some(revision => !revision)) {
    throw new Error('Usage: node scripts/verify-public-paths.mjs [<base>] <head>');
  }
  const head = resolveCommit(args.at(-1), 'head');
  const issues = new Set();
  checkTree(issues, head);

  let base;
  if (args.length === 2) {
    base = resolveCommit(args[0], 'base');
    if (git('Cannot determine whether Git history is shallow.', 'rev-parse', '--is-shallow-repository').trim() !== 'false') {
      throw new Error('Complete Git history is required for a base-to-head check.');
    }
    git('The baseline commit must be an ancestor of the candidate.',
      'merge-base', '--is-ancestor', base, head);
    const baseBlobs = readBaseBlobs(base);
    checkChanges(issues, 'Base-to-head changes', git('Cannot compare the base and head Git trees.',
      'diff-tree', '--no-commit-id', ...rawDiff, base, head, '--'), baseBlobs);
    checkChanges(issues, 'Candidate history', git('Cannot read the candidate Git history.',
      'log', '--format=', '--no-notes', '--no-show-signature', '--no-decorate', '--root', '--diff-merges=separate',
      ...rawDiff, `${base}..${head}`, '--'), baseBlobs);
  }

  if (issues.size) throw new Error([...issues].join('\n'));
  console.log(JSON.stringify({ status: 'verified', head, base, scope: base ? 'tree-and-history' : 'tree' }));
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
