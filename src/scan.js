// `scan <url>`: one command from a URL to automated axe candidates. It checks the redirect chain against the same
// navigation floors as an audit, makes its own workspace, runs the standard collection and prints a plain summary.
// Nothing here is a reviewed finding; the summary, the HTML title and the HTML file name all say so.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { decideNavigation, navigationPolicy, resolveNavigationTarget, startSession, systemHostResolver, clipUrl } from './audit/navigation.js';
import { probeChromium, installChromium, INSTALL_COMMAND, KIT_RELEASE, PLAYWRIGHT_VERSION } from './init.js';
import { scanCandidates } from './audit/report-html.js';
import { parseBrowserChoice, browserLabel, versionNote, startFailure, startAdvice, BrowserChoiceError, BROWSER_ENV } from './browsers.js';

export const SCAN_HTML_NAME = 'a11y-scan-unreviewed.html';
export const SCAN_SUMMARY_LIMIT = 20;
export const SCAN_FETCH_TIMEOUT_MS = 15000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SEVERITY = ['critical', 'serious', 'moderate', 'minor'];

export const SCAN_USAGE = 'Usage: a11y-agent-kit scan <url> [--html [PATH.html]] [--json] [--dir PATH] [--browser chromium|chrome|msedge] [--install]';
export const SCAN_HELP = `${SCAN_USAGE}

Open <url> in a Chromium-based browser, run axe-core and list the results as candidates. They are automated results, not reviewed
findings, and no WCAG success criterion is assessed as a whole.

  --html [PATH.html]  Also write an HTML view. Default: <workspace>/evidence/${SCAN_HTML_NAME}.
                      A PATH must end in .html and contain "unreviewed".
  --json              Print the collection summary as JSON (the same shape as "audit --summary").
  --dir PATH          Workspace directory. Default: ./a11y-audits/<host>, named after the final host.
                      A new ./a11y-audits gets a .gitignore that ignores it; --dir only prints a reminder.
  --browser NAME      chromium, chrome or msedge. Default (or ${BROWSER_ENV}): the first installed of Playwright
                      Chromium, Google Chrome and Microsoft Edge. With Chrome or Edge installed, no download is needed.
  --install           Download Chromium from the Playwright CDN if no browser is found, or if the one found does not start.
                      Never replaces a Chrome or Edge you chose.

Redirects are followed up to 5 hops. HTTPS-to-HTTP, credentials in URLs and, from a public start URL, private network
addresses are refused. Every run keeps its own evidence directory under <workspace>/evidence.

Exit codes: 0 scan completed; 2 run error (partial collection, blocked redirect, network, missing browser); 64 usage.
`;

export class ScanError extends Error {
  constructor(message, { exitCode = 64, reason } = {}) { super(message); this.exitCode = exitCode; this.reason = reason; }
}
const usageError = message => new ScanError(`${message}\n${SCAN_USAGE}`);
// Page- and server-controlled text reaches the terminal; control characters (escape sequences) never do.
const safe = (value, limit = 200) => {
  const chars = [...String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '�')];
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : chars.join('');
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function parseScanArgs(args) {
  const options = { url: undefined, html: false, json: false, dir: undefined, browser: undefined, install: false, help: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (['--json', '--install', '--html', '--dir', '--browser'].includes(arg)) {
      if (seen.has(arg)) throw usageError(`Duplicate ${arg}.`);
      seen.add(arg);
    }
    if (arg === '--json' || arg === '--install') options[arg.slice(2)] = true;
    else if (arg === '--html') {
      const next = args[i + 1];
      if (typeof next === 'string' && !next.startsWith('-') && !/^[a-z][a-z\d+.-]+:/i.test(next) && /\.html?$/i.test(next)) {
        if (!/unreviewed/i.test(path.basename(next))) throw usageError('The --html file name must contain "unreviewed", for example scan-unreviewed.html.');
        options.html = next; i++;
      } else options.html = true;
    } else if (arg === '--dir') {
      const value = args[++i];
      if (!value?.trim() || value.startsWith('-')) throw usageError('--dir needs one directory path.');
      options.dir = value;
    } else if (arg === '--browser') {
      const value = args[++i];
      if (!value?.trim() || value.startsWith('-')) throw usageError('--browser needs one name: chromium|chrome|msedge.');
      options.browser = value;
    } else if (arg.startsWith('-') || !arg.trim()) throw usageError(`Unknown option ${JSON.stringify(arg)}.`);
    else if (options.url !== undefined) throw usageError('Give exactly one URL.');
    else options.url = arg;
  }
  if (options.help) return options;
  if (options.url === undefined) throw usageError('Give the URL to scan.');
  let url;
  try { url = new URL(options.url); } catch { throw usageError(`Not a valid URL: ${JSON.stringify(safe(options.url))}. Use a full address such as https://example.com/.`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw usageError(`Only http and https URLs can be scanned, got ${JSON.stringify(safe(options.url))}.`);
  if (url.username || url.password) throw usageError('Remove the user name and password from the URL; scan does not sign in.');
  options.url = url.href;
  return options;
}

/** Directory name for a URL: lowercase host (punycode for IDN), `_port` for an explicit port, never a path segment. */
export function workspaceName(value) {
  const url = new URL(value);
  let host = url.hostname.toLowerCase();
  if (host.startsWith('[')) host = `ipv6_${host.slice(1, -1).replaceAll(':', '-')}`;
  // Trailing dots name the same host (and are invalid on Windows); 200 characters keep name_port under NAME_MAX.
  host = host.replace(/[^a-z0-9._-]/g, '_').replace(/^\.+/, dots => '_'.repeat(dots.length)).slice(0, 200).replace(/\.+$/, '') || '_';
  return url.port ? `${host}_${url.port}` : host;
}

const REASON_TEXT = {
  invalid_url: 'The redirect target is not a valid URL.',
  non_http_scheme: 'The redirect target is not an http or https URL.',
  credentials_in_url: 'The redirect target carries a user name or password.',
  scheme_downgrade: 'The site redirects from HTTPS to HTTP, which is never followed.',
  private_network_target: 'The address is a cloud metadata address, or a private network address reached from a public start URL.',
  redirect_limit: 'The site redirects more than 5 times. Start from a URL closer to the final page.',
  redirect_loop: 'The site redirects in a loop.',
  missing_location: 'The site answered with a redirect but no Location header.',
  network_error: 'The page could not be fetched.',
};
const blocked = (reason, url, detail) => new ScanError(`${REASON_TEXT[reason] ?? 'The navigation was refused.'} (${reason}: ${safe(clipUrl(url), 300)}${detail ? `; ${safe(detail)}` : ''})`, { exitCode: 2, reason });

/**
 * Follow the start URL's redirect chain without a browser: one GET per hop with `redirect: 'manual'`, at most five
 * redirects, each hop through the audit navigation floors and DNS check. The session is public or private by the start
 * URL, as in an audit; within one scan every hop's origin is the caller's chosen target, so cross-origin hops are allowed.
 */
export async function resolveRedirects(startUrl, { fetch = globalThis.fetch, resolver = systemHostResolver, timeoutMs = SCAN_FETCH_TIMEOUT_MS } = {}) {
  const startPolicy = navigationPolicy({ url: startUrl, followRedirects: true });
  const check = async (url, previousUrl, redirects, policy) => {
    const decision = decideNavigation({ url, previousUrl, redirects, policy, sessionOrigins: new Set([new URL(url).origin]) });
    if (!decision.allowed) throw blocked(decision.reason, url);
    return resolveNavigationTarget({ url, policy, resolver });
  };
  const { decision, session } = startSession(await check(startUrl, null, 0, startPolicy), startPolicy);
  if (!decision.allowed) throw blocked(decision.reason, startUrl);
  const policy = { ...startPolicy, publicSession: session.type === 'public' };
  const chain = [], seen = new Set();
  let url = startUrl;
  for (let redirects = 0; ; redirects++) {
    if (redirects > 0) {
      const screened = await check(url, chain.at(-1).url, redirects, policy);
      if (!screened.allowed) throw blocked(screened.reason, url);
    }
    if (seen.has(url)) throw blocked('redirect_loop', url);
    seen.add(url);
    let response;
    // AbortSignal.timeout is a real upper bound on one request to a server that may never answer; nothing to clear.
    try { response = await fetch(url, { method: 'GET', redirect: 'manual', headers: { accept: 'text/html,*/*;q=0.8' }, signal: AbortSignal.timeout(timeoutMs) }); }
    catch (error) { throw blocked('network_error', url, error?.cause?.code ?? error?.message); }
    await response.body?.cancel?.().catch(() => {});
    chain.push({ url, status: response.status });
    if (!REDIRECT_STATUSES.has(response.status)) return { startUrl, finalUrl: url, status: response.status, chain };
    const location = response.headers.get('location');
    if (!location) throw blocked('missing_location', url);
    try { url = new URL(location, url).href; } catch { throw blocked('invalid_url', url); }
  }
}

async function directorySize(directory) {
  let total = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile()) total += (await fs.lstat(path.join(directory, entry.name)).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

async function askOnce(question) {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  // End of input closes readline: Ctrl+D rejects the question, and a closed stream aborts it here. Both mean "no".
  const abort = new AbortController();
  prompt.once('close', () => abort.abort());
  try { return await prompt.question(question, { signal: abort.signal }); } catch { return ''; } finally { prompt.close(); }
}

const isLink = async file => (await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; }))?.isSymbolicLink() ?? false;

/**
 * The path components a scan names, none of which may be a symlink: every component of --dir below the current
 * directory (every component of an absolute --dir, except the standard macOS root aliases), or a11y-audits/<host>.
 */
function namedComponents(cwd, target) {
  const relative = path.relative(cwd, target);
  const inside = relative === '' || !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
  const parts = [], base = inside ? cwd : path.parse(target).root;
  let current = base;
  for (const part of path.relative(base, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!(process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(current))) parts.push(current);
  }
  return parts;
}
async function assertNoLinks(parts) {
  for (const part of parts) if (await isLink(part)) throw new ScanError(`${safe(part, 500)} is a symlink; give a real directory with --dir.`, { exitCode: 64 });
}

/** Create the workspace and its evidence directory after checking every component the scan names. */
async function prepareWorkspace(cwd, directory) {
  await assertNoLinks([...namedComponents(cwd, directory), path.join(directory, 'evidence')]);
  await fs.mkdir(directory, { recursive: true });
  return fs.realpath(directory);
}

/**
 * Write evidence/audit-manifest.json when it is missing. In the scan's own a11y-audits/<host> workspace, a plain
 * { projectRoot, url } manifest (one an earlier scan wrote) is replaced; any other existing manifest, including every one
 * in a --dir workspace (where init may have written it), is left unchanged unless it already says the same thing.
 */
async function writeScanManifest(projectRoot, url, { owned }) {
  const evidence = path.join(projectRoot, 'evidence'), file = path.join(evidence, 'audit-manifest.json');
  await assertNoLinks([evidence]);
  await fs.mkdir(evidence, { recursive: true });
  const existing = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  const text = `${JSON.stringify({ projectRoot, url }, null, 2)}\n`;
  if (existing) {
    const current = existing.isFile() ? await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => null) : null;
    const plain = current && typeof current === 'object' && !Array.isArray(current) && Object.keys(current).sort().join() === 'projectRoot,url';
    if (plain && current.projectRoot === projectRoot && current.url === url) return { file, state: 'unchanged' };
    if (!plain || !owned) return { file, state: 'kept' };
  }
  const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
  try { await handle.writeFile(text); } finally { await handle.close(); }
  return { file, state: existing ? 'replaced' : 'created' };
}

export const SCAN_GITIGNORE = '# Written by a11y-agent-kit scan when it created this directory. Scan evidence is large and stays local.\n*\n';

/**
 * Create ./a11y-audits if it is missing. Only a directory this call created gets a .gitignore; an existing directory,
 * and a .gitignore the user removed or changed, are left alone. Returns the .gitignore path when one was written.
 */
async function createAuditsRoot(cwd) {
  const root = path.join(cwd, 'a11y-audits');
  try { await fs.mkdir(root); }
  catch (error) { if (error.code === 'EEXIST') return null; throw error; }
  const file = path.join(root, '.gitignore');
  const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try { await handle.writeFile(SCAN_GITIGNORE); } finally { await handle.close(); }
  return file;
}

/** POSIX single quotes, so a pasted command keeps a URL with &, $( ), ; or quotes as one literal argument. */
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

/** The plain-text summary: what ran, what axe reported (at most 20 lines), what was not assessed, and the next step. */
export function formatScanSummary(result, { redirect, workspace, evidenceBytes, htmlPath, manifest } = {}, rows = summaryRows(result)) {
  const lines = ['a11y-agent-kit scan: automated axe results, not reviewed findings', ''];
  const summary = result.summary ?? {};
  const page = result.navigation?.finalUrl ?? redirect?.finalUrl ?? result.manifest?.url ?? '';
  lines.push(`Page:       ${safe(page, 500)}`);
  const chain = redirect?.chain ?? [];
  lines.push(`Redirects:  ${chain.length > 1 ? chain.map(hop => `${safe(hop.url, 300)} (${hop.status})`).join(' → ') : 'none'}`);
  if (redirect && ![200, 203].includes(redirect.status)) lines.push(`HTTP:       the final page answered ${redirect.status}`);
  lines.push(`Workspace:  ${workspace}`);
  const used = result.versions?.browserName ? { name: result.versions.browserName, version: result.versions.browser } : null;
  if (used) {
    lines.push(`Browser:    ${browserLabel(used.name)} ${safe(used.version, 40)}`);
    const note = versionNote(used);
    if (note) lines.push(`Note:       ${safe(note, 300)}`);
  }
  if (manifest?.state === 'kept') lines.push(`Manifest:   ${safe(manifest.file, 500)} was left unchanged; this scan used ${safe(redirect?.finalUrl ?? page, 500)}`);
  if (result.reportPath) lines.push(`Collection: ${result.reportPath}`);
  const seconds = Number.isFinite(summary.durationMs) ? `${(summary.durationMs / 1000).toFixed(1)} s` : 'unknown time';
  const size = Number.isFinite(evidenceBytes) ? ` · evidence ${(evidenceBytes / 1024 / 1024).toFixed(1)} MiB` : '';
  lines.push(`Run:        ${summary.successfulActions ?? '?'} of ${summary.plannedActions ?? '?'} actions succeeded in ${seconds}${size}`);
  const errors = Array.isArray(result.errors) ? result.errors : [];
  lines.push(`Status:     ${result.status === 'collected' ? 'collected' : `${safe(result.status, 20)}: ${plural(errors.length, 'error')}`}`);
  for (const error of errors.slice(0, 5)) lines.push(`  ${safe(error?.code, 80)}: ${safe(error?.message, 300)}`);
  if (errors.length > 5) lines.push(`  ${errors.length - 5} more errors are in the collection JSON.`);
  lines.push('');
  const violations = rows.filter(row => row.disposition === 'violations').length;
  const criteria = new Set(rows.flatMap(row => row.criterionIds));
  if (!rows.length) lines.push('0 candidates. No candidates does not mean the page is accessible: automated rules cover only part of WCAG.');
  else lines.push(`${plural(rows.length, 'candidate')} (${plural(violations, 'axe violation')}, ${rows.length - violations} incomplete: need a manual check) across ${plural(criteria.size, 'WCAG criterion', 'WCAG criteria')}`);
  const evidenceDir = result.reportPath ? path.dirname(result.reportPath) : null;
  const shownPaths = new Set();
  for (const row of rows.slice(0, SCAN_SUMMARY_LIMIT)) {
    const sc = row.criterionIds.length ? row.criterionIds.map(id => `SC ${id}`).join(', ') : 'no WCAG criterion';
    lines.push(`  [${row.impact ?? 'unknown'}] ${row.disposition === 'violations' ? 'violation' : 'incomplete'} · ${safe(row.ruleId, 80)} · ${sc} · ${plural(row.selectors.length, 'target')}`);
    if (row.help) lines.push(`      axe: ${safe(row.help, 200)}`);
    // A file path is printed the first time its evidence ID appears; later candidates show the ID only.
    const evidence = row.evidenceIds[0], showPath = evidence && evidenceDir && !shownPaths.has(evidence);
    if (showPath) shownPaths.add(evidence);
    lines.push(`      first: ${row.selectors.length ? safe(row.selectors[0], 200) : 'no selector recorded'}${evidence ? ` · evidence ${evidence}${showPath ? ` (${path.join(evidenceDir, `${evidence}.json`)})` : ''}` : ''}`);
  }
  if (rows.length > SCAN_SUMMARY_LIMIT) lines.push(`  showing ${SCAN_SUMMARY_LIMIT} of ${rows.length}; all are in the collection JSON (--json) and the HTML view (--html).`);
  lines.push('');
  lines.push('Not assessed: No WCAG success criterion was assessed as a whole. A criterion with no candidate is not a pass.');
  if (htmlPath) lines.push(`HTML (unreviewed automated scan): ${htmlPath}`);
  lines.push('Next: to have your coding agent explore the page and review these candidates, run this in your project:');
  lines.push(`  npx -y a11y-agent-kit@${KIT_RELEASE} init ${shellQuote(safe(page, 2000))}`);
  return lines.join('\n');
}

function summaryRows(result) {
  return scanCandidates(result).map((row, index) => ({ ...row, index })).sort((a, b) =>
    (SEVERITY.indexOf(a.impact) + 5) % 5 - (SEVERITY.indexOf(b.impact) + 5) % 5
    || (a.disposition === 'violations' ? 0 : 1) - (b.disposition === 'violations' ? 0 : 1) || a.index - b.index);
}

/** Run `scan`. Dependencies are injectable so tests can avoid the network and the browser. Never throws. */
export async function runScan(args, { cwd = process.cwd(), env = process.env, out = text => process.stdout.write(text), err = text => process.stderr.write(text),
  fetch = globalThis.fetch, resolver = systemHostResolver, probe = probeChromium, install = installChromium, collect, evidenceSize = directorySize,
  writeHtml, isTTY = Boolean(process.stdin.isTTY && process.stderr.isTTY), ask = askOnce } = {}) {
  const stop = error => {
    if (!(error instanceof ScanError)) error = new ScanError(String(error?.message ?? error), { exitCode: 2 });
    err(`a11y-agent-kit scan: ${error.message.split('\n').map(line => safe(line, 1000)).join('\n')}\n`);
    return { exitCode: error.exitCode };
  };
  try {
    const options = parseScanArgs(args);
    if (options.help) { out(SCAN_HELP); return { exitCode: 0 }; }
    const fixedDir = options.dir === undefined ? null : path.resolve(cwd, options.dir);
    // Checked again when the workspace is created; this catches a bad path before any download or request.
    await assertNoLinks(fixedDir ? [...namedComponents(cwd, fixedDir), path.join(fixedDir, 'evidence')] : namedComponents(cwd, path.join(cwd, 'a11y-audits')));

    let choice;
    try { choice = options.browser !== undefined ? parseBrowserChoice(options.browser, '--browser') : parseBrowserChoice(env[BROWSER_ENV], BROWSER_ENV); }
    catch (error) { if (error instanceof BrowserChoiceError) throw usageError(error.message); throw error; }
    let browser = await probe({ choice });
    // Chrome or Edge chosen explicitly: a Chromium download would not help, so say what is missing and stop.
    if (!browser.ok && browser.missing && !['auto', 'chromium'].includes(choice)) {
      throw new ScanError(browser.message ?? `${browserLabel(choice)} is not installed.`, { exitCode: 2 });
    }
    const downloadable = ['auto', 'chromium'].includes(choice);
    if (!browser.ok) {
      let consent = options.install && downloadable;
      if (!consent && downloadable && isTTY && browser.missing) {
        consent = /^\s*y(es)?\s*$/i.test(await ask(`Chromium for Playwright ${PLAYWRIGHT_VERSION} is not installed. Download it now from the Playwright CDN? [y/N] `));
      }
      if (consent) {
        if (browser.missing) err(`Downloading Chromium from the Playwright CDN (${INSTALL_COMMAND})...\n`);
        else err(`${safe(startFailure(browser), 600)}. Downloading Playwright Chromium ${browser.name === 'chromium' ? 'again' : 'to use instead'}, from the Playwright CDN...\n`);
        // Download progress goes to stderr, so stdout carries only the summary or the --json document.
        const installed = await install({ env, stdio: ['inherit', 2, 2], force: !browser.missing && browser.name === 'chromium' }).catch(error => ({ code: 1, error }));
        if (installed.code !== 0) err(`The download did not finish (${safe(installed.error?.message ?? `exit code ${installed.code}`, 500)}).\n`);
        browser = await probe({ choice });
      }
      if (!browser.ok) {
        throw new ScanError(browser.missing
          ? `${choice === 'auto' ? 'No browser found: Google Chrome and Microsoft Edge are not installed, and ' : ''}Chromium for Playwright ${PLAYWRIGHT_VERSION} is not installed. Install it with:\n  ${INSTALL_COMMAND}${options.install ? '' : '\nor rerun scan with --install.'}`
          : `${safe(startFailure(browser), 600)}${downloadable && options.install ? '' : `\n${startAdvice(browser.name, downloadable ? 'scan' : undefined)}`}`, { exitCode: 2 });
      }
    }

    err(`Checking ${safe(options.url, 300)} ...\n`);
    const redirect = await resolveRedirects(options.url, { fetch, resolver });
    const directory = fixedDir ?? path.join(cwd, 'a11y-audits', workspaceName(redirect.finalUrl));
    if (fixedDir) err(`Scan evidence can be large: if ${safe(fixedDir, 500)} is inside a git repository, add it to .gitignore.\n`);
    else {
      const ignore = await createAuditsRoot(cwd);
      if (ignore) err(`Created ${safe(ignore, 500)} so git ignores the scan evidence in a11y-audits.\n`);
    }
    const projectRoot = await prepareWorkspace(cwd, directory);
    const manifest = await writeScanManifest(projectRoot, redirect.finalUrl, { owned: !fixedDir });
    err(`Scanning ${safe(redirect.finalUrl, 300)} in ${browserLabel(browser.name)} ...\n`);
    collect ??= (await import('./audit/collect.js')).collectAudit;
    // This collection uses the browser the probe found; nothing is set for the rest of the process.
    const result = await collect({ projectRoot, url: redirect.finalUrl }, { browser: browser.name });

    let htmlPath, htmlFailed = false;
    if (options.html && result.reportPath) {
      const target = options.html === true ? path.join(projectRoot, 'evidence', SCAN_HTML_NAME) : path.resolve(cwd, options.html);
      writeHtml ??= async (input, output) => (await import('./audit/report-html.js')).writeAuditReport(input, output);
      try { await writeHtml(result.reportPath, target); htmlPath = target; }
      catch (error) { htmlFailed = true; err(`a11y-agent-kit scan: the HTML view was not written: ${safe(error?.message, 500)}\n`); }
    }
    const evidenceBytes = result.reportPath ? await evidenceSize(path.dirname(result.reportPath)) : undefined;
    if (options.json) {
      const { summarizeAudit } = await import('./audit/review.js');
      out(`${JSON.stringify(summarizeAudit(result))}\n`);
      if (htmlPath) err(`HTML (unreviewed automated scan): ${htmlPath}\n`);
    } else out(`${formatScanSummary(result, { redirect, workspace: projectRoot, evidenceBytes, htmlPath, manifest })}\n`);
    return { exitCode: result.status === 'collected' && !htmlFailed ? 0 : 2, result, redirect, projectRoot };
  } catch (error) { return stop(error); }
}
