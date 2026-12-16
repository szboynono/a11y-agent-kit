// Installs the npm tarball into an empty project without a lockfile, as a user's `npm install` does, and checks what
// the repository's own lockfile can hide: the version command and the Chromium version named in the browser note.
// Usage: node scripts/verify-package-install.mjs [tarball]   (without a tarball, packs this checkout)
import assert from 'node:assert/strict';
import { exec, execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile), shell = promisify(exec);
const root = path.resolve(import.meta.dirname, '..');
const json = async file => JSON.parse(await readFile(file, 'utf8'));
// The limit stops a stalled registry connection from holding the CI job.
const limits = { timeout: 300000, maxBuffer: 16 * 1024 * 1024 };

/** Every playwright-core version under node_modules, nested copies included. */
async function coreVersions(modules) {
  const found = [];
  for (const entry of await readdir(modules, { recursive: true })) {
    if (entry.endsWith(path.join('playwright-core', 'package.json'))) found.push(`${entry.split(path.sep).slice(0, -1).join('/')}@${(await json(path.join(modules, entry))).version}`);
  }
  return found.sort();
}

const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'a11y-package-install-')));
try {
  let tarball = process.argv[2] && path.resolve(process.argv[2]);
  if (!tarball) {
    const { stdout } = await shell('npm pack --ignore-scripts --json --no-update-notifier', { ...limits, cwd: root, env: { ...process.env, npm_config_pack_destination: directory } });
    tarball = path.join(directory, JSON.parse(stdout)[0].filename);
  }
  const project = path.join(directory, 'project'), modules = path.join(project, 'node_modules');
  await mkdir(project);
  await writeFile(path.join(project, 'package.json'), '{ "name": "empty-project", "version": "1.0.0", "private": true }\n');
  await assert.rejects(access(path.join(project, 'package-lock.json')), 'The project must start without a lockfile');
  await shell('npm install --no-audit --no-fund --no-update-notifier "$TARBALL"', { ...limits, cwd: project, env: { ...process.env, TARBALL: tarball } });

  // From the installed package: a tarball passed as an argument can be another version than this checkout.
  const { version } = await json(path.join(modules, 'a11y-agent-kit', 'package.json'));
  const cli = await run(path.join(modules, '.bin', 'a11y-agent-kit'), ['--version'], { ...limits, cwd: project });
  assert.equal(cli.stdout.trim(), version, '--version must print the package version');

  // The expected version comes from the installed Playwright itself: the build its own install command would download.
  const playwright = await run(process.execPath, [path.join(modules, 'playwright', 'cli.js'), 'install', '--dry-run', 'chromium'], { ...limits, cwd: project });
  const pinned = playwright.stdout.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0];
  assert.ok(pinned, `No Chromium version in the Playwright dry run:\n${playwright.stdout}`);
  const { versionNote } = await import(pathToFileURL(path.join(modules, 'a11y-agent-kit', 'src', 'browsers.js')));
  const note = versionNote({ name: 'chrome', version: '1.0.0.0' });
  assert.ok(note?.includes(`is not the Chromium ${pinned} that Playwright pins`), `The note must name Chromium ${pinned}: ${note}`);
  assert.equal(versionNote({ name: 'chrome', version: pinned }), null, 'The pinned version itself needs no note');

  console.log(JSON.stringify({ status: 'verified', version, pinnedChromium: pinned, playwrightCore: await coreVersions(modules) }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
