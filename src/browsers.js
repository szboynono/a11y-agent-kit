// Which Chromium-based browser runs the audit. In order: the Chromium build this Playwright version downloads, then an
// installed Google Chrome, then Microsoft Edge (Playwright channels). `--browser` or A11Y_AGENT_KIT_BROWSER chooses one
// explicitly, with no fallback. The choice is process-wide, so the manifest and the MCP tool schemas stay unchanged.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ToolError } from './evidence.js';

export const BROWSERS = Object.freeze(['chromium', 'chrome', 'msedge']);
export const BROWSER_ENV = 'A11Y_AGENT_KIT_BROWSER';
const LABELS = { chromium: 'Playwright Chromium', chrome: 'Google Chrome', msedge: 'Microsoft Edge' };
export const browserLabel = name => Object.hasOwn(LABELS, String(name)) ? LABELS[name] : 'Chromium';

/**
 * The Chromium version that the Playwright used from `from` pins (the build `playwright install chromium` downloads).
 * Read from Playwright's own playwright-core: an install can also hold another copy for @axe-core/playwright.
 */
export function pinnedChromiumVersion(from = import.meta.url) {
  try {
    const playwright = createRequire(from).resolve('playwright');
    const file = path.join(path.dirname(createRequire(playwright).resolve('playwright-core')), 'browsers.json');
    return JSON.parse(readFileSync(file, 'utf8')).browsers.find(row => row.name === 'chromium')?.browserVersion ?? null;
  } catch { return null; }
}
export const PINNED_CHROMIUM_VERSION = pinnedChromiumVersion();

export class BrowserChoiceError extends Error {}

/** `value` from --browser or the environment: chromium, chrome or msedge (any case); empty or missing means auto. */
export function parseBrowserChoice(value, source = '--browser') {
  if (value === undefined || value === null || value === '') return 'auto';
  const name = String(value).toLowerCase();
  if (BROWSERS.includes(name)) return name;
  throw new BrowserChoiceError(`${source} must be chromium|chrome|msedge, not ${JSON.stringify(String(value).slice(0, 40))}. Omit it to use the first installed of Playwright Chromium, Google Chrome and Microsoft Edge.`);
}

let configured;
let autoPick = null;
/** Set the process-wide choice from a parsed --browser value (undefined leaves the environment and auto in charge). */
export function configureBrowser(choice) {
  const parsed = parseBrowserChoice(choice);
  configured = parsed === 'auto' ? undefined : parsed;
  autoPick = null;
}

/** The effective choice: the --browser flag, then A11Y_AGENT_KIT_BROWSER, then auto. */
export function browserChoice({ flag = configured, env = process.env } = {}) {
  if (flag !== undefined) return parseBrowserChoice(flag, '--browser');
  return parseBrowserChoice(env[BROWSER_ENV], BROWSER_ENV);
}

const isMissing = message => /Executable doesn't exist|executable doesn't exist|Chromium distribution '[^']+' is not found|Please run the following command to download new browsers/i.test(message);
const firstLine = message => message.split('\n').find(line => line.trim())?.trim() ?? 'unknown error';

async function defaultType() { return (await import('playwright')).chromium; }

async function tryLaunch(type, name, options) {
  try {
    const browser = await type.launch({ headless: true, ...options, ...(name === 'chromium' ? {} : { channel: name }) });
    return { ok: true, name, browser };
  } catch (error) {
    const message = String(error?.message ?? error);
    return { ok: false, name, missing: isMissing(message), detail: firstLine(message) };
  }
}

/** One sentence without its final period: which installed browser failed, and why. */
export const startFailure = ({ name, detail }) => `${browserLabel(name)} is installed but did not start: ${String(detail ?? 'unknown error').replace(/\.+$/, '')}`;

/** What to do about an installed browser that does not start. `rerun` is the command that accepts --install, when that can help. */
export function startAdvice(name, rerun) {
  if (!rerun) return `Repair or update ${browserLabel(name)}, or choose another browser with --browser or ${BROWSER_ENV}.`;
  return name === 'chromium'
    ? `Rerun ${rerun} with --install to download Playwright Chromium again, or use an installed browser with --browser chrome|msedge.`
    : `Repair or update ${browserLabel(name)}, or rerun ${rerun} with --install to download Playwright Chromium and use it instead.`;
}

function missingMessage(name, explicit) {
  return explicit
    ? `${browserLabel(name)} was chosen with --browser ${name} or ${BROWSER_ENV}=${name}, but it is not installed. Install it, choose another browser (chromium|chrome|msedge), or unset the choice to use the first installed one.`
    : 'No supported browser is installed: Playwright Chromium, Google Chrome and Microsoft Edge were not found.';
}

/**
 * Launch the chosen browser (or, for auto, the first that starts) and return { ok, name, browser } or
 * { ok: false, missing, explicit, tried, detail, message }. Auto stops at a browser that exists but fails to start,
 * so a broken install is reported instead of silently switching browsers.
 */
async function launchChoice(choice, options, type, { remember = false } = {}) {
  const explicit = choice !== 'auto';
  const order = explicit ? [choice] : remember && autoPick ? [autoPick, ...BROWSERS.filter(name => name !== autoPick)] : BROWSERS;
  const tried = [];
  for (const name of order) {
    const result = await tryLaunch(type, name, options);
    if (result.ok) { if (!explicit && remember) autoPick = name; return { ...result, explicit }; }
    tried.push({ name, missing: result.missing, detail: result.detail });
    if (!result.missing) return { ok: false, missing: false, explicit, name, tried, detail: result.detail, message: `${startFailure(result)}. ${startAdvice(name)}` };
  }
  return { ok: false, missing: true, explicit, name: explicit ? choice : 'chromium', tried, detail: tried[0]?.detail, message: missingMessage(choice, explicit) };
}

/** Probe for init and scan: launch, read the version, close. Never throws for a missing or broken browser. */
export async function selectBrowser({ choice = 'auto', browserType, options = { timeout: 60000 } } = {}) {
  const type = browserType ?? await defaultType();
  const result = await launchChoice(choice, options, type);
  if (!result.ok) return result;
  try { return { ok: true, name: result.name, explicit: result.explicit, version: result.browser.version() }; }
  finally { await result.browser.close().catch(() => {}); }
}

/** Launch for an audit session; `choice` is for this launch only. Throws AUDIT_BROWSER_NOT_FOUND or the launch error; returns { browser, name }. */
export async function launchBrowser(options = {}, { browserType, env = process.env, choice = browserChoice({ env }) } = {}) {
  const type = browserType ?? await defaultType();
  // A long-lived process (serve) starts its later sessions with the browser that worked first.
  const result = await launchChoice(choice, options, type, { remember: true });
  if (result.ok) return { browser: result.browser, name: result.name };
  if (result.missing) throw new ToolError('AUDIT_BROWSER_NOT_FOUND', result.message);
  throw new ToolError('AUDIT_BROWSER_START_FAILED', result.message);
}

/** A note when a system browser's version differs from the Chromium build Playwright pins. */
export function versionNote({ name, version } = {}) {
  if (!name || name === 'chromium' || !version || !PINNED_CHROMIUM_VERSION || version === PINNED_CHROMIUM_VERSION) return null;
  return `${browserLabel(name)} ${version} is not the Chromium ${PINNED_CHROMIUM_VERSION} that Playwright pins; results may differ slightly from the pinned Chromium.`;
}
