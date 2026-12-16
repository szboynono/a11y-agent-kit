// One-command onboarding: write a minimal audit manifest, check Chromium, print MCP snippets and a plain prompt.
// It never rewrites an existing file unless --force is given for the manifest; MCP files are only ever created.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import packageJson from '../package.json' with { type: 'json' };
import { isPrivateHost } from './audit/navigation.js';
import { selectBrowser, parseBrowserChoice, browserLabel, versionNote, startFailure, startAdvice, BrowserChoiceError, BROWSER_ENV } from './browsers.js';

const require = createRequire(import.meta.url);

/** The snippets pin the current package release so every host starts the same server version. */
export const KIT_RELEASE = packageJson.version;
export const DEFAULT_URL = 'http://127.0.0.1:3000/';
export const DEFAULT_MANIFEST = 'evidence/audit-manifest.json';
const SKILL_PATH = fileURLToPath(new URL('../skills/a11y-audit/SKILL.md', import.meta.url));
export const PLAYWRIGHT_VERSION = require('playwright/package.json').version;
export const INSTALL_COMMAND = `npx -y playwright@${PLAYWRIGHT_VERSION} install chromium`;
// Playwright reads these host overrides directly and as npm_config_/npm_package_config_ variants; any of them would
// send the browser download somewhere other than the Playwright CDN mirrors built into Playwright.
const DOWNLOAD_HOST_VARIABLES = new Set(['playwright_download_host', 'playwright_chromium_download_host']
  .flatMap(name => [name, `npm_config_${name}`, `npm_package_config_${name}`]).concat('pw_test_cdn_that_should_work'));

export const USAGE = 'Usage: a11y-agent-kit init [URL] [--manifest PATH] [--mcp-source PATH] [--client claude|cursor|codex] [--browser chromium|chrome|msedge] [--force] [--write] [--install]';
export const CLIENTS = Object.freeze(['claude', 'cursor', 'codex']);

export class InitError extends Error {}

export function parseInitArgs(args) {
  const options = { url: undefined, manifest: DEFAULT_MANIFEST, force: false, write: false, install: false, browser: undefined };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['--force', '--write', '--install'].includes(arg)) {
      if (seen.has(arg)) throw new InitError(`Duplicate ${arg}. ${USAGE}`);
      seen.add(arg); options[arg.slice(2)] = true;
    } else if (arg === '--manifest' || arg === '--mcp-source') {
      const value = args[++i];
      if (arg === '--mcp-source' && seen.has(arg)) throw new InitError(`Duplicate ${arg}. ${USAGE}`);
      if (seen.has(arg) || !value?.trim() || value.startsWith('-')) throw new InitError(`${arg} needs one file path. ${USAGE}`);
      seen.add(arg); options[arg === '--manifest' ? 'manifest' : 'mcpSource'] = value;
    } else if (arg === '--browser') {
      const value = args[++i];
      if (options.browser !== undefined) throw new InitError(`Duplicate --browser. ${USAGE}`);
      if (!value?.trim() || value.startsWith('-')) throw new InitError(`--browser needs one of chromium, chrome, msedge. ${USAGE}`);
      try { options.browser = parseBrowserChoice(value, '--browser'); }
      catch (error) { throw new InitError(`${error.message} ${USAGE}`); }
    } else if (arg === '--client') {
      const value = args[++i];
      if (value === undefined || value.startsWith('-')) throw new InitError(`--client needs one of ${CLIENTS.join(', ')}. ${USAGE}`);
      for (const name of value.split(',')) {
        if (!CLIENTS.includes(name)) throw new InitError(`Unknown --client ${JSON.stringify(name)}; use ${CLIENTS.join(', ')}. ${USAGE}`);
        options.clients ??= [];
        if (options.clients.includes(name)) throw new InitError(`Duplicate --client ${name}. ${USAGE}`);
        options.clients.push(name);
      }
    } else if (arg.startsWith('-') || !arg.trim()) throw new InitError(`Unknown option ${JSON.stringify(arg)}. ${USAGE}`);
    else if (options.url !== undefined) throw new InitError(`Give at most one URL. ${USAGE}`);
    else options.url = arg;
  }
  options.urlGiven = options.url !== undefined;
  options.url = normalizeUrl(options.url ?? DEFAULT_URL);
  return options;
}

function normalizeUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new InitError(`Not a valid URL: ${JSON.stringify(value)}. Use a full address such as ${DEFAULT_URL}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new InitError(`Only http and https URLs can be audited, got ${JSON.stringify(value)}.`);
  if (url.username || url.password) throw new InitError('Remove the user name and password from the URL; the kit does not sign in.');
  return url.href;
}

export function mcpServerEntry(release = KIT_RELEASE) {
  return { command: 'npx', args: ['-y', `a11y-agent-kit@${release}`, 'serve'] };
}

async function statMcpSource(file) {
  try {
    return await fs.stat(file);
  } catch (error) {
    const reason = error.code === 'ENOENT' ? 'path does not exist' : error.code;
    throw new InitError(`Could not use --mcp-source path ${JSON.stringify(file)} (${reason}).`);
  }
}

async function localMcpServerEntry(cwd, value) {
  const source = path.resolve(cwd, value);
  const stat = await statMcpSource(source);
  if (process.platform !== 'win32' && source.includes('\\')) {
    throw new InitError('--mcp-source needs a path without literal backslashes on this platform.');
  }
  if (stat.isDirectory()) {
    const cli = path.join(source, 'src', 'cli.js');
    if (!(await statMcpSource(cli)).isFile()) throw new InitError(`Expected a regular file at ${JSON.stringify(cli)}.`);
    return { command: 'node', args: [cli, 'serve'] };
  }
  if (!stat.isFile() || !source.toLowerCase().endsWith('.tgz')) {
    throw new InitError('--mcp-source needs a source checkout or a regular .tgz file.');
  }
  // npm treats SCP-like specs as Git URLs and cannot resolve Windows UNC paths as local archives.
  if (/^[^@]+@[^:.]+\.[^:]+:.+$/.test(source) || (process.platform === 'win32' && source.startsWith('\\\\'))) {
    throw new InitError('--mcp-source needs an archive path npm can resolve locally. Move the .tgz to a local directory with a simpler name.');
  }
  // Without bin links, npm exec can fall through to an installed release on PATH.
  return { command: 'npm', args: ['exec', '--yes', '--bin-links', '--package', `file:${source}`, '--', 'a11y-agent-kit', 'serve'] };
}

/** The three host snippets. Claude Code and Cursor read JSON `mcpServers`; Codex reads TOML `mcp_servers`. */
export function mcpSnippets(release = KIT_RELEASE) {
  return snippetsForEntry(mcpServerEntry(release));
}

function snippetsForEntry(entry) {
  // TOML basic strings also require escaping DEL, which JSON.stringify leaves literal.
  const tomlString = value => JSON.stringify(value).replaceAll('\u007f', '\\u007f');
  const json = `${JSON.stringify({ mcpServers: { 'a11y-agent-kit': entry } }, null, 2)}\n`;
  const toml = `[mcp_servers.a11y-agent-kit]\ncommand = ${tomlString(entry.command)}\nargs = [${entry.args.map(tomlString).join(', ')}]\n`;
  return [
    { client: 'claude', host: 'Claude Code', file: '.mcp.json', format: 'json', text: json, entry },
    { client: 'cursor', host: 'Cursor', file: path.join('.cursor', 'mcp.json'), format: 'json', text: json, entry },
    { client: 'codex', host: 'Codex', file: path.join('.codex', 'config.toml'), format: 'toml', text: toml, entry,
      note: 'Codex reads a project .codex/config.toml only in trusted projects; otherwise add it to ~/.codex/config.toml.' },
  ];
}

/** True for a loopback, private-network or localhost URL: the user's own app or dev server, not a deployed site. */
export function isLocalUrl(url) {
  try { return isPrivateHost(new URL(url).hostname); } catch { return true; }
}

/** Plain-language prompt for the user's own agent. Evidence vocabulary stays in the skill document. */
export function agentPrompt({ url = DEFAULT_URL, manifest = DEFAULT_MANIFEST } = {}) {
  const local = isLocalUrl(url);
  return [
    local ? `Check my running app at ${url} for accessibility problems with a11y-agent-kit, using ${manifest}.`
      : `Check the site at ${url} for accessibility problems with a11y-agent-kit, using ${manifest}. I am authorized to test it.`,
    `Follow the installed audit skill at "${SKILL_PATH}", look at the screenshots before saying anything about how the page looks, and ${local
      ? 'do not change my code.' : 'do not submit forms, sign in or take actions with side effects on the site.'}`,
    'When you finish, give me the HTML report, where the evidence is saved, and what you did not check.',
  ].join('\n');
}

async function lstatOrNull(file) {
  try { return await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function describeWriteError(error, file) {
  const reasons = { EACCES: 'permission denied', EPERM: 'permission denied', ENOTDIR: 'a parent path is not a directory', EROFS: 'read-only file system', EISDIR: 'it is a directory' };
  return new InitError(`Could not write ${file}: ${reasons[error.code] ?? error.message}. Choose another path with --manifest or fix the directory permissions.`);
}

/** Create the manifest; an existing one is kept unless `force`, and only a regular file may be replaced. */
export async function writeManifest({ cwd, manifest, url, force }) {
  const projectRoot = await fs.realpath(cwd);
  const file = path.resolve(projectRoot, manifest);
  const text = `${JSON.stringify({ projectRoot, url }, null, 2)}\n`;
  const existing = await lstatOrNull(file).catch(error => { throw describeWriteError(error, file); });
  if (existing && !force) {
    let current;
    try { current = JSON.parse(await fs.readFile(file, 'utf8')); } catch { current = undefined; }
    return { state: 'kept', file, projectRoot, url: typeof current?.url === 'string' ? current.url : undefined };
  }
  if (existing && !existing.isFile()) throw new InitError(`${file} exists and is not a regular file; --force only replaces a regular file.`);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, { flag: existing ? 'w' : 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') return { state: 'kept', file, projectRoot };
    throw describeWriteError(error, file);
  }
  return { state: existing ? 'replaced' : 'created', file, projectRoot, url };
}

const TOML_SEGMENT = /[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'/;
const TOML_KEY = String.raw`(?:${TOML_SEGMENT.source})(?:[ \t]*\.[ \t]*(?:${TOML_SEGMENT.source}))*`;
const TOML_STATEMENT = new RegExp(String.raw`^(?:(\[\[?)[ \t]*(${TOML_KEY})[ \t]*(\]\]?)|(${TOML_KEY})[ \t]*=[ \t]*(\S[\s\S]*))$`);

/** Split TOML into statements without comments, or null for an unclosed string or bracket. Values are not validated. */
function tomlStatements(text) {
  const statements = [];
  let current = '', depth = 0;
  for (let i = 0; i < text.length;) {
    const char = text[i];
    if (char === '"' || char === "'") {
      const mark = text.startsWith(char.repeat(3), i) ? char.repeat(3) : char, start = i;
      for (i += mark.length; !text.startsWith(mark, i); i += char === '"' && text[i] === '\\' ? 2 : 1) {
        if (i >= text.length || (mark.length === 1 && text[i] === '\n')) return null;
      }
      i += mark.length;
      // A multi-line string may end with one or two quotes of its own.
      if (mark.length === 3) while (text[i] === char) i++;
      current += text.slice(start, i);
      continue;
    }
    if (char === '#') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (char === '\n' && depth === 0) { statements.push(current.trim()); current = ''; i++; continue; }
    if (char === '[' || char === '{') depth++;
    if ((char === ']' || char === '}') && --depth < 0) return null;
    current += char; i++;
  }
  if (depth) return null;
  return [...statements, current.trim()].filter(Boolean);
}

/** 'present' when any spelling defines mcp_servers.a11y-agent-kit, 'absent' when a new table can be appended, else 'unreadable'. */
function tomlEntryState(text) {
  const statements = tomlStatements(text.replace(/^\uFEFF/, ''));
  if (!statements) return 'unreadable';
  const segments = key => key.match(new RegExp(TOML_SEGMENT.source, 'g')).map(part => {
    if (part[0] === "'") return part.slice(1, -1);
    if (part[0] !== '"') return part;
    try { return JSON.parse(part); } catch { return part; }
  });
  let table = [], closed = false;
  for (const statement of statements) {
    const match = TOML_STATEMENT.exec(statement);
    if (!match || (match[1] && match[1].length !== match[3].length)) return 'unreadable';
    const keys = match[1] ? segments(match[2]) : [...table, ...segments(match[4])];
    if (match[1]) table = keys;
    if (keys[0] !== 'mcp_servers') continue;
    if (keys[1] === 'a11y-agent-kit') return 'present';
    // An inline table or an array of tables cannot be extended by a later [mcp_servers.x] table.
    if (keys.length === 1 && (!match[1] || match[1] === '[[')) {
      if (match[5]?.includes('a11y-agent-kit')) return 'present';
      closed = true;
    }
  }
  return closed ? 'unreadable' : 'absent';
}

/** Whether a directory between projectRoot and `file` is a symlink, so a write would land somewhere else. */
async function hasLinkedParent(projectRoot, file) {
  let current = projectRoot;
  for (const part of path.relative(projectRoot, path.dirname(file)).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if ((await lstatOrNull(current))?.isSymbolicLink()) return true;
  }
  return false;
}

/** Replace `file` atomically with `text`, keeping its permission bits. */
async function replaceFile(file, text, mode) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.a11y-${randomUUID()}`);
  try {
    await fs.writeFile(temporary, text, { flag: 'wx', mode });
    await fs.chmod(temporary, mode);
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

/**
 * Merge the a11y-agent-kit entry into an existing settings file, for an explicitly selected client. Other entries and
 * keys are kept. A file that already has an a11y-agent-kit entry, cannot be parsed, or is not a regular file is left alone.
 */
async function mergeMcpFile(projectRoot, file, snippet) {
  if (!(await fs.lstat(file)).isFile()) return 'unreadable';
  let handle, stat, text;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    stat = await handle.stat();
    if (!stat.isFile()) return 'unreadable';
    text = await handle.readFile('utf8');
  } catch (error) {
    if (error.code === 'ELOOP') return 'unreadable';
    throw error;
  } finally { await handle?.close(); }
  // Checked again just before each write: the directory may have been replaced while the file was read.
  const replace = async next => {
    if (await hasLinkedParent(projectRoot, file)) return 'linked';
    await replaceFile(file, next, stat.mode & 0o777);
    return 'merged';
  };
  if (snippet.format === 'toml') {
    const entry = tomlEntryState(text);
    if (entry === 'unreadable') return entry;
    if (entry === 'present') return text.includes(snippet.text) ? 'unchanged' : 'different';
    return replace(`${text}${!text || text.endsWith('\n') ? '' : '\n'}${text.trim() ? '\n' : ''}${snippet.text}`);
  }
  let current;
  try { current = JSON.parse(text); } catch { return 'unreadable'; }
  const servers = current?.mcpServers;
  if (!current || typeof current !== 'object' || Array.isArray(current) || (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers)))) return 'unreadable';
  if (servers && Object.hasOwn(servers, 'a11y-agent-kit')) return isDeepStrictEqual(servers['a11y-agent-kit'], snippet.entry) ? 'unchanged' : 'different';
  const indent = text.match(/^\{\s*?\n([ \t]+)"/)?.[1] ?? 2;
  const next = { ...current, mcpServers: { ...servers, 'a11y-agent-kit': snippet.entry } };
  return replace(`${JSON.stringify(next, null, indent)}\n`);
}

/**
 * With `write`, create each missing config file. An existing file is never opened for writing unless `merge` (the client
 * was chosen with --client), and then only to add the a11y-agent-kit entry.
 */
export async function writeMcpFiles({ projectRoot, snippets, write, merge = false }) {
  const results = [];
  for (const snippet of snippets) {
    const file = path.join(projectRoot, snippet.file);
    if (!write) { results.push({ ...snippet, state: 'printed' }); continue; }
    try {
      if (await hasLinkedParent(projectRoot, file)) { results.push({ ...snippet, state: 'linked' }); continue; }
      const stat = await lstatOrNull(file);
      if (stat && !merge) { results.push({ ...snippet, state: 'exists' }); continue; }
      if (stat) { results.push({ ...snippet, state: await mergeMcpFile(projectRoot, file, snippet) }); continue; }
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, snippet.text, { flag: 'wx' });
      results.push({ ...snippet, state: 'created' });
    } catch (error) {
      if (error.code === 'EEXIST') results.push({ ...snippet, state: 'exists' });
      else results.push({ ...snippet, state: 'failed', error: describeWriteError(error, file).message });
    }
  }
  return results;
}

/**
 * Launch the browser an audit would use, the same way an audit does: the chosen one, or for auto the first installed
 * of Playwright Chromium, Google Chrome and Microsoft Edge (src/browsers.js). Adds Chromium's path when it is used.
 */
export async function probeChromium({ choice = 'auto' } = {}) {
  const result = await selectBrowser({ choice });
  if (result.name !== 'chromium') return result;
  const { chromium } = await import('playwright');
  return { ...result, executablePath: chromium.executablePath() };
}

/** Child environment for the download: host overrides are dropped so only the Playwright CDN is used. */
export function installEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !DOWNLOAD_HOST_VARIABLES.has(name.toLowerCase())));
}

/**
 * Download Chromium with this package's own Playwright CLI from the Playwright CDN; output streams to the user.
 * `force` reinstalls a build that is present but does not start, which Playwright would otherwise skip.
 */
export function installChromium({ env = process.env, stdio = 'inherit', force = false } = {}) {
  const cli = path.join(path.dirname(require.resolve('playwright/package.json')), 'cli.js');
  const childEnv = installEnv(env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'install', ...(force ? ['--force'] : []), 'chromium'], { env: childEnv, stdio });
    child.on('error', reject);
    child.on('close', code => resolve({ code }));
  });
}

function indent(text, prefix = '     ') {
  return text.trimEnd().split('\n').map(line => `${prefix}${line}`).join('\n');
}

/** The closing line: Chromium first when it is not usable, then the app (or site), the agent restart and the prompt. */
function nextStep({ url, chromium, install }) {
  const system = chromium.explicit && ['chrome', 'msedge'].includes(chromium.name);
  const first = chromium.ok ? '' : chromium.missing
    ? system ? `install ${browserLabel(chromium.name)} first (or choose another browser with --browser), then `
      : `install Chromium first (${INSTALL_COMMAND}${install ? '' : ', or rerun init with --install'}), then `
    : 'fix the browser problem above first, then ';
  const rest = isLocalUrl(url)
    ? `start your app at ${url}, restart your agent so it loads the MCP server, then paste the prompt.`
    : `check that ${url} is reachable from this machine and that you are authorized to test it, restart your agent so it loads the MCP server, then paste the prompt.`;
  return `Next: ${first}${rest}`;
}

/**
 * Run `init`. Dependencies are injectable so tests never download or launch anything.
 * Returns { exitCode, lines } after writing every line to `out`.
 */
export async function runInit(args, { cwd = process.cwd(), env = process.env, out = text => process.stdout.write(text),
  probe = probeChromium, install = installChromium } = {}) {
  const options = parseInitArgs(args);
  // Checked before anything is written: --browser, else A11Y_AGENT_KIT_BROWSER, else auto.
  let choice = options.browser;
  if (choice === undefined) {
    try { choice = parseBrowserChoice(env[BROWSER_ENV], BROWSER_ENV); }
    catch (error) { if (error instanceof BrowserChoiceError) throw new InitError(error.message); throw error; }
  }
  const serverSnippets = options.mcpSource === undefined
    ? mcpSnippets()
    : snippetsForEntry(await localMcpServerEntry(cwd, options.mcpSource));
  const lines = [];
  const say = (text = '') => { lines.push(text); out(`${text}\n`); };
  let exitCode = 0;

  const manifest = await writeManifest({ cwd, manifest: options.manifest, url: options.url, force: options.force });
  const relativeManifest = path.relative(manifest.projectRoot, manifest.file) || manifest.file;
  const promptUrl = manifest.state === 'kept' && manifest.url ? manifest.url : options.url;
  say('a11y-agent-kit init');
  say();
  say('1. Audit manifest');
  if (manifest.state === 'kept') {
    say(`   ${relativeManifest} already exists, left unchanged.${manifest.url ? ` It audits ${manifest.url}.` : ''}`);
    if (options.urlGiven && manifest.url !== options.url) say(`   To audit ${options.url} instead, rerun with --force to replace it.`);
    else say('   Rerun with --force to replace it.');
  } else {
    say(`   ${manifest.state === 'created' ? 'Created' : 'Replaced'} ${relativeManifest}`);
    say(`   url: ${manifest.url}`);
    say(`   projectRoot: ${manifest.projectRoot}`);
  }

  say();
  say(`2. Browser for Playwright ${PLAYWRIGHT_VERSION}`);
  say('   With Google Chrome or Microsoft Edge installed, no download is needed.');
  // Chrome or Edge chosen explicitly: a Chromium download would not help.
  const downloadable = choice === 'auto' || choice === 'chromium';
  let chromium = await probe({ choice });
  if (!chromium.ok && options.install && downloadable) {
    if (chromium.missing) say(`   Not usable yet. Downloading Chromium from the Playwright CDN (${INSTALL_COMMAND})...`);
    else say(`   ${startFailure(chromium)}. Downloading Playwright Chromium ${chromium.name === 'chromium' ? 'again' : 'to use instead'}, from the Playwright CDN...`);
    const installed = await install({ env, force: !chromium.missing && chromium.name === 'chromium' }).catch(error => ({ code: 1, error }));
    if (installed.code !== 0) say(`   The download did not finish (${installed.error?.message ?? `exit code ${installed.code}`}).`);
    chromium = await probe({ choice });
  }
  const label = chromium.name ? browserLabel(chromium.name) : 'Chromium';
  if (chromium.ok) {
    say(`   OK: ${label} ${chromium.version}`);
    if (chromium.executablePath) say(`   ${chromium.executablePath}`);
    const note = versionNote(chromium);
    if (note) say(`   Note: ${note}`);
  } else {
    exitCode = 1;
    if (chromium.missing && !downloadable) say(`   ${chromium.message ?? `${label} is not installed.`}`);
    else if (chromium.missing) {
      say(`   Missing${choice === 'auto' ? ': Google Chrome and Microsoft Edge are not installed either' : ''}. Install Chromium with:`);
      say(`     ${INSTALL_COMMAND}`);
      if (!options.install) say('   or rerun init with --install to download it from the Playwright CDN.');
    } else {
      say(`   ${startFailure(chromium)}`);
      if (!downloadable || !options.install) say(`   ${startAdvice(chromium.name, downloadable ? 'init' : undefined)}`);
    }
  }

  say();
  const selected = options.clients ? serverSnippets.filter(snippet => options.clients.includes(snippet.client)) : serverSnippets;
  const snippets = await writeMcpFiles({ projectRoot: manifest.projectRoot, snippets: selected, write: options.write, merge: Boolean(options.clients) });
  say(options.write ? '3. MCP server for your agent' : '3. MCP server for your agent (printed only; rerun with --write to create missing files)');
  for (const snippet of snippets) {
    say();
    if (snippet.state === 'created') say(`   ${snippet.host}: created ${snippet.file}`);
    else if (snippet.state === 'exists') say(`   ${snippet.host}: ${snippet.file} already exists, left unchanged. Add this entry to it yourself:`);
    else if (snippet.state === 'merged') say(`   ${snippet.host}: added the a11y-agent-kit entry to ${snippet.file}; other entries are unchanged.`);
    else if (snippet.state === 'unchanged') say(`   ${snippet.host}: ${snippet.file} already has this a11y-agent-kit entry.`);
    else if (snippet.state === 'different') say(`   ${snippet.host}: ${snippet.file} already has a different a11y-agent-kit entry, left unchanged. To use this release, replace it with:`);
    else if (snippet.state === 'unreadable') say(`   ${snippet.host}: ${snippet.file} is not a regular ${snippet.format.toUpperCase()} file init can read, left unchanged. Add this entry to it yourself:`);
    else if (snippet.state === 'linked') say(`   ${snippet.host}: ${path.dirname(snippet.file)} is a symlink, so init did not write ${snippet.file}. Add this entry to it yourself:`);
    else if (snippet.state === 'failed') { exitCode = 1; say(`   ${snippet.host}: ${snippet.error} Add this entry yourself:`); }
    else say(`   ${snippet.host} (${snippet.file}):`);
    if (!['created', 'merged', 'unchanged'].includes(snippet.state)) say(indent(snippet.text));
    if (snippet.note) say(`   ${snippet.note}`);
  }

  say();
  say('4. Paste this into your coding agent:');
  say();
  say(indent(agentPrompt({ url: promptUrl, manifest: relativeManifest })));
  say();
  say(nextStep({ url: promptUrl, chromium, install: options.install }));
  return { exitCode, lines, manifest, chromium, snippets };
}
