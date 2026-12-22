import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Browser, Dialog, Page } from 'puppeteer-core';
import {
  downloadPrintableVersion,
  getCertifications,
  getEmployment,
  getSearchAnswer,
  openEmploymentHistory,
  openProfile,
  REGISTRY_URL,
  REQUEST_NOT_VERIFIED,
  RegistryRow,
  SEL_NUMBER_INPUT,
  SEL_NUMBER_SUBMIT,
  throwIfRequestNotVerified,
} from '../registry/cli';
import { ambientIdleActivity, closeBrowser, hardenPageFingerprint, humanClick, humanType, openBankBrowser, randomSleep } from '../shared/browser';
import { ServiceConfig } from './config';
import type { ConnectionFailureLog } from './connectionFailureLog';
import type { SurfsharkController } from './surfshark';
import { getLookalikeRow, getNameMatch, getNumberAsRead, getRegistryName } from './registryCheck';
import { getAgencies, getCertificates } from './registryFormat';
import { CheckedSearch, NameMatch, NumberSearch, RegistryCheckStatus, RegistryLookupOutcome, RegistryNyInput, RegistryNyOutput, RegistryPerson } from './types';

const LOG_PREFIX = '[registry-service]';
const REGION = 'NY';
const NO_DATA_FOUND = 'No Data Found';
const MAX_SEARCH_ATTEMPTS = 3;
const FIRST_NAME_INPUT = '#first_name';
const LAST_NAME_INPUT = '#last_name';
// The name form's button id was not read from the live page: the second selector covers it if the id is another.
const NAME_SUBMIT = '#submit_name_search, #SearchByNameForm [type="submit"]';
const SEARCH_CRITERIA = '.search_criteria';
const RESULT_NUMBERS = '.search_results td.first_col';
const RESULT_NAMES = '.search_results td.name';
const NAVIGATION_TIMEOUT_MS = 30_000;
const SEARCH_CRITERIA_TIMEOUT_MS = 15_000;
const FAILURE_SOURCE = 'lookup';
// The two ways the Registry "does not let us in": its own WAF block, or the PC's name resolution/network dying
// (through a blocked or dead Surfshark exit). Either one is worth moving the VPN to another city and trying again.
const VPN_WORTHY_ERROR = /(ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_RESET|ERR_ADDRESS_UNREACHABLE|ERR_TIMED_OUT|does not resolve|unable to resolve|no connection)/i;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RegistryNyLookup {
  constructor(
    private readonly config: ServiceConfig,
    private readonly surfshark: SurfsharkController,
    private readonly connectionFailureLog: ConnectionFailureLog
  ) {}

  public async getOutcome(input: RegistryNyInput): Promise<RegistryLookupOutcome> {
    const downloadDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-download-'));
    try {
      return await this.getOutcomeRotatingCities(input, downloadDirectory);
    } finally {
      fs.rmSync(downloadDirectory, { recursive: true, force: true });
    }
  }

  // One browser per attempt: switching the VPN tears down the old connection, so a fresh browser and profile
  // start each try. Only block/connection failures rotate the city; a selector or formatting error is thrown
  // straight back so it is retried by the queue instead of pointlessly cycling the VPN.
  private async getOutcomeRotatingCities(input: RegistryNyInput, downloadDirectory: string): Promise<RegistryLookupOutcome> {
    const maxAttempts = this.surfshark.isEnabled()
      ? 1 + Math.min(this.config.surfshark.maxRotations, this.surfshark.getCityCount())
      : 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await this.rotateVpnOrWarn();
      }
      let browser: Browser | undefined;
      try {
        // A Chrome process and a throwaway profile per lookup: the ones running at the same time share no cookies and no crash.
        browser = await openBankBrowser({ bank: 'registry' }, { headless: this.config.headless, forbidRemote: true });
        const page = await this.getPreparedPage(browser);
        return await this.getLookupOutcome(page, input, downloadDirectory);
      } catch (error) {
        lastError = error;
        // Taken here, before the next attempt moves the VPN: the record describes the exit that failed.
        await this.connectionFailureLog.recordIfNameResolutionFailure({
          source: FAILURE_SOURCE,
          problem: getErrorMessage(error),
          ticketId: input.ticketId,
          registryNumber: input.number,
          attempt: attempt + 1,
        });
        if (!this.isVpnWorthyError(error)) {
          throw error;
        }
        console.warn(`${LOG_PREFIX} lookup blocked or offline (${getErrorMessage(error)}); rotating Surfshark and retrying...`);
      } finally {
        await this.closeBrowserQuietly(browser);
      }
    }
    throw lastError;
  }

  private async rotateVpnOrWarn(): Promise<void> {
    try {
      const city = await this.surfshark.connectToNextCity();
      console.log(`${LOG_PREFIX} Surfshark moved to ${city}; retrying the lookup.`);
    } catch (error) {
      console.warn(`${LOG_PREFIX} could not switch Surfshark city: ${getErrorMessage(error)}`);
    }
  }

  private isVpnWorthyError(error: unknown): boolean {
    if (!this.surfshark.isEnabled()) {
      return false;
    }
    const message = getErrorMessage(error);
    return REQUEST_NOT_VERIFIED.test(message) || VPN_WORTHY_ERROR.test(message);
  }

  private async getPreparedPage(browser: Browser): Promise<Page> {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(45_000);
    await hardenPageFingerprint(page);
    await page.setViewport({ width: 1366, height: 900 });
    page.on('dialog', (dialog) => {
      void this.dismissDialog(dialog);
    });
    return page;
  }

  private async getLookupOutcome(page: Page, input: RegistryNyInput, downloadDirectory: string): Promise<RegistryLookupOutcome> {
    const { ticketId, applicantData } = input;
    const person = applicantData?.firstName && applicantData?.lastName ? applicantData : null;
    const search = await this.getCheckedSearch(page, input.number, person);
    if (search.error) {
      return { output: { data: { error: search.error, ...(search.check && { check: search.check }) }, ticketId, region: REGION } };
    }
    if (!search.found.row) {
      return { output: { data: { error: search.found.notFound || NO_DATA_FOUND }, ticketId, region: REGION } };
    }

    await openProfile(page);
    await throwIfRequestNotVerified(page, 'profile');
    const certifications = await getCertifications(page);
    await openEmploymentHistory(page);
    await throwIfRequestNotVerified(page, 'employment history');
    const employment = await getEmployment(page);
    const download = await downloadPrintableVersion(page, downloadDirectory);
    const printableVersion = fs.readFileSync(download.filePath);

    const output: RegistryNyOutput = {
      data: {
        number: search.number,
        certificates: getCertificates(certifications.address, certifications.issuedAt, certifications.statusDate, certifications.type),
        previousAgencies: getAgencies(employment.agencyAddress, employment.dateFromRaw, employment.validDates),
        reason: employment.reason,
        ...(search.check && { check: search.check }),
      },
      result: { data: { ...certifications, ...employment } },
      ticketId,
      region: REGION,
    };
    return { output, printableVersion };
  }

  // The number is checked against the applicant's name so a misread digit never brings in someone else's record.
  private async getCheckedSearch(page: Page, readNumber: string, person: RegistryPerson | null): Promise<CheckedSearch> {
    const found = await this.getNumberSearch(page, readNumber);
    const listedAs = found.row?.name;
    if (!person || (!listedAs && !found.notFound)) {
      return { number: readNumber, found };
    }
    if (listedAs && getNameMatch(listedAs, person) === NameMatch.Same) {
      return { number: readNumber, found, check: { status: RegistryCheckStatus.Confirmed, read: readNumber } };
    }

    const correctedNumber = await this.getCorrectedNumber(page, readNumber, person);
    const recheck = correctedNumber ? await this.getNumberSearch(page, correctedNumber) : undefined;
    if (correctedNumber && recheck?.row) {
      return { number: correctedNumber, found: recheck, check: { status: RegistryCheckStatus.Corrected, read: readNumber, number: correctedNumber } };
    }
    if (listedAs) {
      // The search by name left the number's results page.
      const foundAgain = await this.getNumberSearch(page, readNumber);
      return { number: readNumber, found: foundAgain, check: { status: RegistryCheckStatus.NameDiffers, read: readNumber, name: listedAs } };
    }

    const error = found.notFound || `Registry number ${readNumber} belongs to someone else on the NY Home Care Registry. Check the digits on the certificate.`;
    return { number: readNumber, found: {}, check: { status: RegistryCheckStatus.Unconfirmed, read: readNumber }, error };
  }

  private async getCorrectedNumber(page: Page, readNumber: string, person: RegistryPerson): Promise<string | undefined> {
    const rows = await this.getRowsByNameOrEmpty(page, person);
    const lookalikeRow = getLookalikeRow(readNumber, rows, person);
    return lookalikeRow ? getNumberAsRead(readNumber, lookalikeRow.number) : undefined;
  }

  private async getNumberSearch(page: Page, number: string): Promise<NumberSearch> {
    await this.submitNumber(page, parseInt(number, 10).toString());
    if (this.isOnHomePage(page)) {
      return { notFound: NO_DATA_FOUND };
    }
    const answer = await getSearchAnswer(page);
    if (answer.notFound) {
      return { notFound: answer.criteria };
    }
    return { row: answer.rows[0] ?? { number, name: '' } };
  }

  // The Registry often sends a submit back to its home page: the number is typed and sent again before giving up.
  private async submitNumber(page: Page, searchNumber: string): Promise<void> {
    for (let attempt = 1; attempt <= MAX_SEARCH_ATTEMPTS; attempt++) {
      await page.goto(REGISTRY_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(SEL_NUMBER_INPUT, { visible: true });
      await ambientIdleActivity(page, 1200, 2500);
      await humanClick(page, SEL_NUMBER_INPUT);
      await randomSleep(200, 500);
      await humanType(page, SEL_NUMBER_INPUT, searchNumber);
      const typedNumber = await page.$eval(SEL_NUMBER_INPUT, (element) => (element as HTMLInputElement).value);
      if (typedNumber !== searchNumber) {
        throw new Error('The registry number field does not hold the expected value after typing.');
      }
      await ambientIdleActivity(page, 600, 1500);
      await this.clickAndWaitForNextPage(page, SEL_NUMBER_SUBMIT);

      if (await this.isRequestRefused(page)) {
        this.throwIfLastAttempt(attempt, 'search');
        continue;
      }
      if (!this.isOnHomePage(page)) {
        return;
      }
    }
  }

  private async getRowsByNameOrEmpty(page: Page, person: RegistryPerson): Promise<RegistryRow[]> {
    try {
      return await this.getRowsByName(page, person);
    } catch (error) {
      console.warn(`${LOG_PREFIX} the search by name failed, the number is not corrected: ${(error as Error).message}`);
      return [];
    }
  }

  private async getRowsByName(page: Page, person: RegistryPerson): Promise<RegistryRow[]> {
    for (let attempt = 1; attempt <= MAX_SEARCH_ATTEMPTS; attempt++) {
      await page.goto(REGISTRY_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(LAST_NAME_INPUT, { visible: true });
      await ambientIdleActivity(page, 1200, 2500);
      await humanType(page, FIRST_NAME_INPUT, getRegistryName(person.firstName).split(' ')[0]);
      await humanType(page, LAST_NAME_INPUT, getRegistryName(person.lastName));
      await ambientIdleActivity(page, 600, 1500);
      await this.clickAndWaitForNextPage(page, NAME_SUBMIT);

      if (await this.isRequestRefused(page)) {
        this.throwIfLastAttempt(attempt, 'search by name');
        continue;
      }
      await this.waitForSearchCriteria(page);
      return this.getResultRows(page);
    }
    return [];
  }

  private async getResultRows(page: Page): Promise<RegistryRow[]> {
    const numbers = await this.getInnerTexts(page, RESULT_NUMBERS);
    const names = await this.getInnerTexts(page, RESULT_NAMES);
    return numbers.map((number, index) => ({ number: number.trim(), name: (names[index] ?? '').trim() }));
  }

  private async getInnerTexts(page: Page, selector: string): Promise<string[]> {
    return page.$$eval(selector, (elements) => elements.map((element) => (element as HTMLElement).innerText));
  }

  private async clickAndWaitForNextPage(page: Page, selector: string): Promise<void> {
    const navigation = this.waitForNavigation(page);
    await humanClick(page, selector);
    await navigation;
    await randomSleep(800, 1600);
  }

  private async waitForNavigation(page: Page): Promise<void> {
    try {
      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    } catch (error) {
      // No navigation is an answer too: the caller reads the page it is left on.
    }
  }

  private async waitForSearchCriteria(page: Page): Promise<void> {
    try {
      await page.waitForSelector(SEARCH_CRITERIA, { timeout: SEARCH_CRITERIA_TIMEOUT_MS });
    } catch (error) {
      // A results page without the criteria box is read as it is: no rows.
    }
  }

  private isOnHomePage(page: Page): boolean {
    return page.url().includes(REGISTRY_URL);
  }

  private async isRequestRefused(page: Page): Promise<boolean> {
    const pageText = await page.evaluate(() => document.body?.innerText ?? '');
    return REQUEST_NOT_VERIFIED.test(pageText);
  }

  private throwIfLastAttempt(attempt: number, step: string): void {
    if (attempt === MAX_SEARCH_ATTEMPTS) {
      throw new Error(`The Registry refused the request at "${step}": "We were unable to verify your request. Please try again."`);
    }
    console.warn(`${LOG_PREFIX} the Registry refused the ${step} (attempt ${attempt}/${MAX_SEARCH_ATTEMPTS}).`);
  }

  private async dismissDialog(dialog: Dialog): Promise<void> {
    try {
      await dialog.dismiss();
    } catch (error) {
      // The dialog is already gone with its page.
    }
  }

  private async closeBrowserQuietly(browser: Browser | undefined): Promise<void> {
    if (!browser) {
      return;
    }
    try {
      await closeBrowser(browser);
    } catch (error) {
      console.warn(`${LOG_PREFIX} the browser did not close cleanly: ${(error as Error).message}`);
    }
  }
}
