import * as fs from 'fs';
import puppeteer, { Browser, ElementHandle, Page } from 'puppeteer-core';
import { ScraperError } from '../models/scraper-errors';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Picks a random delay in `[minMs, maxMs]` - used anywhere a FIXED delay would look too
 *  robotic/uniform to the site (typing cadence, pauses after opening a popup, etc). */
export function randomDelay(minMs: number, maxMs: number): number {
  return minMs + Math.random() * (maxMs - minMs);
}

/** `sleep` with a randomized duration - see `randomDelay`. */
export function randomSleep(minMs: number, maxMs: number): Promise<void> {
  return sleep(randomDelay(minMs, maxMs));
}

/** Clicks `selector` like a real user instead of puppeteer's default (which teleports the mouse
 *  straight to the element's exact center and does an instant, zero-duration mousedown/up) -
 *  moves the mouse there over several steps, lands on a randomized point within the element
 *  (not always dead-center), and holds the button down for a randomized delay. Falls back to a
 *  plain `page.click()` if the element has no bounding box (e.g. hidden/detached). */
export async function humanClick(page: Page, selector: string): Promise<void> {
  const element = await page.$(selector);
  if (!element) {
    await page.click(selector); // let puppeteer raise its normal "no node found" error
    return;
  }
  try {
    await humanClickElement(page, element);
  } finally {
    await element.dispose();
  }
}

/** Same as `humanClick`, but on an already-resolved `ElementHandle` - use this when the target
 *  must be found by something other than a CSS selector (e.g. matched by its own attributes
 *  rather than by DOM position). */
export async function humanClickElement(page: Page, element: ElementHandle): Promise<void> {
  // `boundingBox()` does NOT scroll the element into view first (unlike puppeteer's own
  // `element.click()`) - without this, rows below the fold of a long table (e.g. most of
  // "Consulta Histórica") report a box that's outside the actual viewport, so the mouse "clicks"
  // empty space instead of the row and the onclick handler never fires. Confirmed real cause of
  // rows intermittently timing out waiting for their modal despite working fine when clicked
  // manually (manual clicks scroll the page first).
  await element.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest' })).catch(() => undefined);
  await randomSleep(80, 180); // let the scroll actually settle before measuring the box

  const box = await element.boundingBox();
  if (!box || box.width === 0 || box.height === 0) {
    await element.click();
    return;
  }

  const x = box.x + box.width * (0.3 + Math.random() * 0.4);
  const y = box.y + box.height * (0.3 + Math.random() * 0.4);

  await page.mouse.move(x, y, { steps: Math.round(randomDelay(15, 25)) });
  await randomSleep(40, 120);
  await page.mouse.down();
  await randomSleep(40, 120);
  await page.mouse.up();
}

/** Types `text` into `selector` one character at a time with a RANDOMIZED per-keystroke delay
 *  (unlike puppeteer's own `type()` `delay` option, which is a fixed constant) - real typing
 *  cadence isn't perfectly uniform, and the banks are confirmed to flag suspiciously
 *  uniform/instant input as bot traffic. */
export async function humanType(page: Page, selector: string, text: string): Promise<void> {
  await page.focus(selector);
  for (const char of text) {
    await page.keyboard.type(char, { delay: randomDelay(60, 180) });
  }
}

/** Patches a handful of the most common headless/automation "tells" that survive even with
 *  `--disable-blink-features=AutomationControlled` on some Chrome versions. Cheap defense-in-
 *  depth; call once per new page, before any navigation. */
export async function hardenPageFingerprint(page: Page): Promise<void> {
  // Headless Chrome advertises itself as "HeadlessChrome/..." in the UA (header and navigator.userAgent);
  // bank WAFs (BBVA) serve a block page for it.
  const userAgent = await page.browser().userAgent();
  if (/Headless/i.test(userAgent)) await page.setUserAgent(userAgent.replace(/Headless/gi, ''));

  await page.evaluateOnNewDocument(() => {
    // Real Chromium defines `webdriver` on `Navigator.prototype` itself when automated -
    // patching only the instance (as opposed to the prototype getter) still leaves it
    // discoverable via `Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver')`.
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true });

    Object.defineProperty(navigator, 'languages', { get: () => ['es-UY', 'es', 'en-US', 'en'] });

    // A real Chrome install always exposes a couple of PDF-related plugins shaped like actual
    // Plugin objects (name/filename/description) - a bare non-empty array of numbers (the
    // previous patch here) fails any check that reads `plugins[0].name`, which is itself a tell.
    const fakePlugins = [
      { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    ];
    Object.defineProperty(navigator, 'plugins', { get: () => fakePlugins });

    // Headless/automated Chrome can omit `window.chrome` (or leave it without `.runtime`) -
    // real Chrome always has it.
    if (!(window as any).chrome) {
      (window as any).chrome = { runtime: {} };
    }

    // `navigator.permissions.query({name:'notifications'})` reporting 'denied' while
    // `Notification.permission` reports 'default' is a well-known automation mismatch (real
    // Chrome always keeps the two in sync).
    try {
      const originalQuery = window.navigator.permissions.query.bind(window.navigator.permissions);
      // @ts-ignore - loosened for fingerprint consistency only, not real permission semantics
      window.navigator.permissions.query = (parameters: any) =>
        parameters?.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission } as PermissionStatus)
          : originalQuery(parameters);
    } catch {
      // Permissions API not available in this context - nothing to patch.
    }

    // Headless Chrome's software (SwiftShader) WebGL renderer is a strong automation signal -
    // report a realistic hardware-backed vendor/renderer regardless of what's actually running.
    try {
      const getParameterProto = WebGLRenderingContext.prototype.getParameter;
      WebGLRenderingContext.prototype.getParameter = function (parameter: number) {
        if (parameter === 37445) return 'Intel Inc.'; // UNMASKED_VENDOR_WEBGL
        if (parameter === 37446) return 'Intel Iris OpenGL Engine'; // UNMASKED_RENDERER_WEBGL
        return getParameterProto.call(this, parameter);
      };
    } catch {
      // WebGL not available in this context - nothing to patch.
    }
  });
}

/** Spreads the same total wait as `randomSleep` across 1-3 small, randomly-placed mouse moves
 *  instead of one long idle gap - a real user is rarely completely still between clicks, and a
 *  page with zero pointer activity for seconds at a time is itself a plausible automation tell.
 *  Safe to use as a drop-in replacement for `randomSleep` anywhere the page is already open. */
export async function ambientIdleActivity(page: Page, minMs: number, maxMs: number): Promise<void> {
  const total = randomDelay(minMs, maxMs);
  const steps = 1 + Math.floor(Math.random() * 3);
  const viewport = page.viewport();
  const width = viewport?.width ?? 1366;
  const height = viewport?.height ?? 900;

  let remaining = total;
  for (let i = 0; i < steps; i++) {
    const chunk = remaining / (steps - i);
    await sleep(chunk * (0.3 + Math.random() * 0.4));
    await page.mouse
      .move(Math.random() * width, Math.random() * height, { steps: Math.round(randomDelay(10, 20)) })
      .catch(() => undefined);
    remaining -= chunk;
  }
  await sleep(Math.max(0, remaining));
}

/** Common install locations for Chrome/Edge on Windows, macOS and Linux, in preference order. */
const DEFAULT_CHROME_PATHS: string[] = [
  // Windows
  `${process.env['PROGRAMFILES']}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env['LOCALAPPDATA']}\\Google\\Chrome\\Application\\chrome.exe`,
  `${process.env['PROGRAMFILES']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env['PROGRAMFILES(X86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  // macOS
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  // Linux
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/microsoft-edge',
];

/**
 * Resolves the executable to use for a locally-launched browser: `CHROME_PATH` env var if set,
 * otherwise the first known Chrome/Edge install found on disk. Throws a descriptive error if
 * none can be found, since puppeteer-core cannot launch a browser it can't locate.
 */
export function resolveLocalChromePath(): string {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv) {
    if (!fs.existsSync(fromEnv)) {
      throw new Error(`CHROME_PATH is set to "${fromEnv}" but no file exists there.`);
    }
    return fromEnv;
  }

  const found = DEFAULT_CHROME_PATHS.find((p) => p && fs.existsSync(p));
  if (!found) {
    throw new Error(
      'Could not auto-detect a local Chrome/Edge install. Set CHROME_PATH in .env to the full ' +
        'path of your browser executable (e.g. "C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe").'
    );
  }
  return found;
}

/** Parses a boolean env value (1/true/yes/on, 0/false/no/off); warns and returns `fallback` for
 *  anything else. `logPrefix` is the bank tag used in the warning, e.g. "itau". */
export function parseBooleanEnv(raw: string | undefined, fallback: boolean, logPrefix: string): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;

  const value = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  console.warn(`[${logPrefix}] unrecognized boolean value "${raw}"; defaulting to ${fallback ? 'true' : 'false'}.`);
  return fallback;
}

export interface GetBrowserOptions {
  /** Overrides the BANK_SCRAPER_HEADLESS env var. */
  headless?: boolean;
  /** Throw instead of connecting to BROWSERLESS_WS_ENDPOINT (credentials must stay on this machine). */
  forbidRemote?: boolean;
}

export interface BankBrowserConfig {
  /** Log tag and error `bank`, e.g. "itau". */
  bank: 'itau' | 'bbva' | 'brou' | 'registry';
  /** Optional env var holding a persistent Chrome profile directory (local runs only). */
  userDataDirEnv?: string;
  /** Told whether a person can interact with the browser (local and visible), once it is known. */
  onInteractive?: (interactive: boolean) => void;
}

/** The ONE headless switch for every bank and every mode (CLI and worker): BANK_SCRAPER_HEADLESS. The old per-bank
 *  ITAU_HEADLESS / BBVA_HEADLESS no longer exist; a value left in an old .env is reported instead of silently ignored. */
export const HEADLESS_ENV = 'BANK_SCRAPER_HEADLESS';

function warnLegacyHeadlessEnv(bank: string): void {
  for (const legacy of ['ITAU_HEADLESS', 'BBVA_HEADLESS']) {
    if (process.env[legacy]?.trim()) console.warn(`[${bank}] ${legacy} is no longer used and is ignored: set ${HEADLESS_ENV} instead.`);
  }
}

/** Connects to BROWSERLESS_WS_ENDPOINT when set (unless remote browsers are forbidden), otherwise
 *  launches the local Chrome/Edge. Shared by every bank so they start the browser identically. */
export async function openBankBrowser(config: BankBrowserConfig, options: GetBrowserOptions = {}): Promise<Browser> {
  const { bank } = config;
  const wsEndpoint = process.env.BROWSERLESS_WS_ENDPOINT;

  if (wsEndpoint) {
    if (options.forbidRemote) {
      throw new ScraperError(
        'CONFIG_ERROR',
        'BROWSERLESS_WS_ENDPOINT is set but remote browsers are forbidden in this mode: bank credentials must not leave this machine.',
        { bank: bank === 'registry' ? undefined : bank }
      );
    }
    console.log(`[${bank}] connecting to remote Browserless...`);
    config.onInteractive?.(false);
    return puppeteer.connect({ browserWSEndpoint: wsEndpoint });
  }

  const executablePath = resolveLocalChromePath();
  const headless = options.headless ?? parseBooleanEnv(process.env[HEADLESS_ENV], false, bank);
  warnLegacyHeadlessEnv(bank);
  config.onInteractive?.(!headless);
  const userDataDir = (config.userDataDirEnv && process.env[config.userDataDirEnv]?.trim()) || undefined;
  console.log(
    `[${bank}] launching local browser (${executablePath}), headless=${headless}` +
      `${userDataDir ? `, persistent profile=${userDataDir}` : ''}...`
  );
  return puppeteer.launch({
    executablePath,
    headless,
    userDataDir,
    args: ['--disable-blink-features=AutomationControlled'],
  });
}

/** A locally-launched browser must be closed (kills the process); a remote/connected
 *  Browserless session should only be disconnected (leaves the remote session alive). */
export async function closeBrowser(browser: Browser): Promise<void> {
  if (process.env.BROWSERLESS_WS_ENDPOINT) {
    await browser.disconnect();
  } else {
    await browser.close();
  }
}
