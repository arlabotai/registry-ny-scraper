/**
 * Standalone CLI for the NY State Home Care Registry search by registry number (public site, no login, no worker, no Firebase).
 *   npm run scrape:registry -- 1100622      (ts-node)        |   npm run build && npm run start:registry -- 1100622
 * The number comes from the first argument, else REGISTRY_NUMBER, else the default below.
 * Reuses the bank anti-detection toolkit (shared/browser.ts): same Chrome launch flags, isolated context, hardenPageFingerprint,
 * human-like mouse movement, clicks and typing cadence. Headless by default here (`BANK_SCRAPER_HEADLESS=false` shows Chrome). After the search it opens the person's profile page,
 * then follows the same steps as arla's RegistryScraper.registryNy with the same selectors: certifications, Employment History tab, reason and the printable version download.
 * Output: output/registry/<number>/result.json + result.png + employment.png + download/<printable version file>
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Page } from 'puppeteer-core';
import { ambientIdleActivity, closeBrowser, hardenPageFingerprint, HEADLESS_ENV, humanClick, humanType, openBankBrowser, parseBooleanEnv, randomSleep, sleep } from '../shared/browser';
import { ensureDir, OUTPUT_DIR, startLogFile } from '../shared/output';

export const REGISTRY_URL = 'https://healthapps.health.ny.gov/professionals/home_care/registry/home.action';
const DEFAULT_REGISTRY_NUMBER = '1100622';
export const SEL_NUMBER_INPUT = '#registry_number';
export const SEL_NUMBER_SUBMIT = '#submit_number_search';
/** One result row per person: a link-styled submit button named resinums[<id>] (the id changes per person). */
const SEL_PROFILE_BUTTON = 'button.linkbutton[name^="resinums["]';
const SEL_SEARCH_CRITERIA = '.search_criteria';
const SEL_RESULT_NUMBERS = '.search_results td.first_col';
const SEL_RESULT_NAMES = '.search_results td.name';
const SEL_RESULT_NAME_BUTTON = '.name button';
const SEL_EMPLOYMENT_TAB = '#empl';
const SEL_PRINTABLE_VERSION = '.printable_version a';
const NO_DATA_FOUND = /No Data Found/i;
export const REQUEST_NOT_VERIFIED = /unable to verify your request/i;
const SPANISH_MONTHS: Record<string, string> = {
  enero: 'January',
  febrero: 'February',
  marzo: 'March',
  abril: 'April',
  mayo: 'May',
  junio: 'June',
  julio: 'July',
  agosto: 'August',
  septiembre: 'September',
  octubre: 'October',
  noviembre: 'November',
  diciembre: 'December',
};

export interface RegistryRow {
  number: string;
  name: string;
}

export interface RegistrySearchAnswer {
  criteria: string;
  rows: RegistryRow[];
  notFound: boolean;
}

export interface RegistryCertifications {
  type: string[];
  address: string[];
  issuedAt: string[];
  statusDate: string[];
}

export interface RegistryEmployment {
  agencyAddress: string[];
  dateFromRaw: string[];
  validDates: (string | null)[];
  reason: string | null;
}

export interface RegistryDownload {
  fileName: string;
  filePath: string;
  bytes: number;
}

export interface RegistryResult {
  registryNumber: string;
  url: string;
  title: string;
  scrapedAt: string;
  tables: string[][][];
  text: string;
  search?: RegistrySearchAnswer;
  certifications?: RegistryCertifications;
  employment?: RegistryEmployment;
  download?: RegistryDownload;
}

export function resolveRegistryNumber(argv: string[], env: NodeJS.ProcessEnv): string {
  const raw = (argv[0] ?? env.REGISTRY_NUMBER ?? DEFAULT_REGISTRY_NUMBER).trim();
  if (!/^\d{1,20}$/.test(raw)) throw new Error('The registry number must be digits only (max 20, the site field limit).');
  return raw;
}

/** Fills the registry number like a person (mouse move, click, uneven keystrokes) and presses the search button. */
export async function searchByRegistryNumber(page: Page, registryNumber: string): Promise<void> {
  await page.goto(REGISTRY_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(SEL_NUMBER_INPUT, { visible: true });
  await ambientIdleActivity(page, 1200, 2500);

  await humanClick(page, SEL_NUMBER_INPUT);
  await randomSleep(200, 500);
  await humanType(page, SEL_NUMBER_INPUT, registryNumber);
  const typed = await page.$eval(SEL_NUMBER_INPUT, (el) => (el as HTMLInputElement).value);
  if (typed !== registryNumber) throw new Error('The registry number field does not hold the expected value after typing.');

  await ambientIdleActivity(page, 600, 1500);
  // The button's onclick returns false; the page then submits itself, so wait for whatever navigation follows the click.
  const navigated = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
  await humanClick(page, SEL_NUMBER_SUBMIT);
  const nav = await navigated;
  await randomSleep(800, 1600);
  if (!nav && page.url() === REGISTRY_URL) {
    throw new Error('Search submitted but the page did not move on (no navigation after the click).');
  }
  console.log(`[registry] OK: search submitted, moved to the next page (${page.url()}).`);
}

/** Clicks the person's profile button on the results page and logs whether the profile page opened. */
export async function openProfile(page: Page): Promise<void> {
  await page.waitForSelector(SEL_PROFILE_BUTTON, { visible: true, timeout: 15_000 }).catch(() => {
    throw new Error('No profile button on the results page (registry number not found, or the layout changed).');
  });
  const count = (await page.$$(SEL_PROFILE_BUTTON)).length;
  if (count > 1) console.warn(`[registry] ${count} results listed; opening the first one.`);
  const before = page.url();
  await ambientIdleActivity(page, 800, 1800);
  const navigated = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
  await humanClick(page, SEL_PROFILE_BUTTON);
  const nav = await navigated;
  await randomSleep(800, 1600);
  if (!nav && page.url() === before) throw new Error('Profile button clicked but the page did not change.');
  console.log(`[registry] OK: profile page opened (${page.url()}).`);
}

export async function readResultPage(page: Page, registryNumber: string): Promise<RegistryResult> {
  const data = await page.evaluate(() => {
    const clean = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
    const tables = Array.from(document.querySelectorAll('table')).map((t) =>
      Array.from(t.querySelectorAll('tr'))
        .map((tr) => Array.from(tr.querySelectorAll('th,td')).map((c) => clean(c.textContent)))
        .filter((r) => r.some((c) => c !== ''))
    );
    return { title: document.title, url: location.href, tables: tables.filter((t) => t.length > 0), text: (document.body?.innerText ?? '').trim() };
  });
  return { registryNumber, scrapedAt: new Date().toISOString(), ...data };
}

export async function getSearchAnswer(page: Page): Promise<RegistrySearchAnswer> {
  await page.waitForSelector(SEL_SEARCH_CRITERIA, { timeout: 15_000 }).catch(() => undefined);
  const criteria = ((await getInnerTexts(page, SEL_SEARCH_CRITERIA))[0] ?? '').trim();
  const numbers = await getInnerTexts(page, SEL_RESULT_NUMBERS);
  const names = await getInnerTexts(page, SEL_RESULT_NAMES);
  const rows = numbers.map((number, index) => ({ number: number.trim(), name: (names[index] ?? '').trim() }));
  const notFound = NO_DATA_FOUND.test(criteria);
  const nameButtons = (await page.$$(SEL_RESULT_NAME_BUTTON)).length;
  if (!notFound && rows.length === 0 && nameButtons === 0) {
    throw new Error('The NY Home Care Registry did not answer the search (no result and no "No Data Found").');
  }
  console.log(`[registry] OK: search answered (${rows.length} row(s), ${nameButtons} name button(s), not found: ${notFound}).`);
  return { criteria, rows, notFound };
}

export async function getCertifications(page: Page): Promise<RegistryCertifications> {
  return {
    type: await getInnerTexts(page, '.profile_table td.first_col'),
    address: await getInnerTexts(page, 'address'),
    issuedAt: await getInnerTexts(page, 'td:nth-child(3)'),
    statusDate: await getInnerTexts(page, 'td.last_col'),
  };
}

export async function openEmploymentHistory(page: Page): Promise<void> {
  const before = page.url();
  await ambientIdleActivity(page, 800, 1800);
  const navigated = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
  await humanClick(page, SEL_EMPLOYMENT_TAB);
  const navigation = await navigated;
  await randomSleep(800, 1600);
  if (!navigation && page.url() === before) {
    throw new Error('Employment History tab clicked but the page did not change.');
  }
  console.log(`[registry] OK: Employment History opened (${page.url()}).`);
}

export async function getEmployment(page: Page): Promise<RegistryEmployment> {
  const agencyAddress = await getInnerTexts(page, '.profile_table tbody .address');
  const dateFromRaw = await getInnerTexts(page, '.profile_table tbody td:nth-child(2)');
  const dateToRaw = await getInnerTexts(page, '.profile_table tbody td:nth-child(3)');
  const reason = await page.$$eval('.right_column tr', (rows) => {
    const reasonRow = rows.find((row) => row.querySelector('th')?.innerText.trim() === 'Reason');
    return reasonRow?.querySelector('td')?.innerText.trim() || null;
  });
  return { agencyAddress, dateFromRaw, validDates: dateToRaw.map(getValidDateOrNull), reason };
}

export async function downloadPrintableVersion(page: Page, downloadDir: string): Promise<RegistryDownload> {
  fs.rmSync(downloadDir, { recursive: true, force: true });
  ensureDir(downloadDir);
  const session = await page.createCDPSession();
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, browserContextId: page.browserContext().id });
  await page.waitForSelector(SEL_PRINTABLE_VERSION, { visible: true, timeout: 10_000 });
  await ambientIdleActivity(page, 600, 1500);
  await humanClick(page, SEL_PRINTABLE_VERSION);
  const fileName = await getDownloadedFileName(downloadDir, 60_000);
  const filePath = path.join(downloadDir, fileName);
  const bytes = fs.statSync(filePath).size;
  console.log(`[registry] OK: printable version downloaded (${fileName}, ${bytes} bytes).`);
  return { fileName, filePath, bytes };
}

export async function throwIfRequestNotVerified(page: Page, step: string): Promise<void> {
  const pageText = await page.evaluate(() => document.body?.innerText ?? '');
  if (REQUEST_NOT_VERIFIED.test(pageText)) {
    throw new Error(`The Registry refused the request at "${step}": "We were unable to verify your request. Please try again."`);
  }
}

async function getInnerTexts(page: Page, selector: string): Promise<string[]> {
  return page.$$eval(selector, (elements) => elements.map((element) => (element as HTMLElement).innerText));
}

function getValidDateOrNull(dateText: string): string | null {
  const translated = dateText.replace(/\b(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/gi, (month) => SPANISH_MONTHS[month.toLowerCase()]);
  return Number.isNaN(new Date(translated).getTime()) ? null : dateText;
}

async function getDownloadedFileName(downloadDir: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const finishedFiles = fs.readdirSync(downloadDir).filter((name) => !name.endsWith('.crdownload'));
    if (finishedFiles.length > 0) {
      const filePath = path.join(downloadDir, finishedFiles[0]);
      const sizeBefore = fs.statSync(filePath).size;
      await sleep(300);
      if (sizeBefore > 0 && sizeBefore === fs.statSync(filePath).size) {
        return finishedFiles[0];
      }
    }
    await sleep(250);
  }
  throw new Error('The printable version was not downloaded in time.');
}

async function main(): Promise<void> {
  startLogFile('registry');
  let registryNumber: string;
  try {
    registryNumber = resolveRegistryNumber(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[registry] ${err instanceof Error ? err.message : 'invalid input'}`);
    process.exitCode = 1;
    return;
  }

  // Headless unless BANK_SCRAPER_HEADLESS says otherwise (e.g. =false to watch Chrome).
  const headless = parseBooleanEnv(process.env[HEADLESS_ENV], true, 'registry');
  const browser = await openBankBrowser({ bank: 'registry' }, { headless });
  const context = await browser.createBrowserContext().catch(() => undefined);
  const page = context ? await context.newPage() : await browser.newPage();
  try {
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(45_000);
    await hardenPageFingerprint(page);
    await page.setViewport({ width: 1366, height: 900 });
    page.on('dialog', (dialog) => void dialog.dismiss().catch(() => undefined));

    console.log(`[registry] searching registry number ${registryNumber}...`);
    await searchByRegistryNumber(page, registryNumber);
    await throwIfRequestNotVerified(page, 'search');
    const search = await getSearchAnswer(page);
    const outDir = path.join(OUTPUT_DIR, 'registry', registryNumber);
    ensureDir(outDir);
    if (search.notFound) {
      fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({ registryNumber, scrapedAt: new Date().toISOString(), search }, null, 2), 'utf-8');
      console.log(`[registry] done: the Registry answered "${search.criteria}" -> ${outDir}`);
      return;
    }

    await openProfile(page);
    await throwIfRequestNotVerified(page, 'profile');
    const profile = await readResultPage(page, registryNumber);
    await page.screenshot({ path: path.join(outDir, 'result.png'), fullPage: true }).catch(() => undefined);
    const certifications = await getCertifications(page);

    await openEmploymentHistory(page);
    await throwIfRequestNotVerified(page, 'employment history');
    const employment = await getEmployment(page);
    await page.screenshot({ path: path.join(outDir, 'employment.png'), fullPage: true }).catch(() => undefined);

    const download = await downloadPrintableVersion(page, path.join(outDir, 'download'));
    const result: RegistryResult = { ...profile, search, certifications, employment, download };
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2), 'utf-8');
    console.log(`[registry] done: ${result.tables.length} table(s), ${result.text.length} chars of text, file ${download.fileName} -> ${outDir}`);
  } catch (err) {
    console.error(`[registry] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    await page.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await closeBrowser(browser).catch(() => undefined);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[registry] unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
