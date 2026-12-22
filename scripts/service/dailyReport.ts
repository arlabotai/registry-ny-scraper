import { Slack } from 'arla-core';
import { ServiceConfig } from './config';
import { getNewYorkClock } from './newYorkTime';
import { RegistryQueue } from './registryQueue';
import { RegistryStats, StatsSummary, TimedLookup } from './registryStats';

const LOG_PREFIX = '[registry-service]';
const SERVICE_NAME = 'Registry NY';
// The report covers every agency: Slack's "Client" field says so instead of naming one.
const ALL_TENANTS = 'all';
const REPORT_HOUR_IN_NEW_YORK = 19;
const CHECK_INTERVAL_MILLISECONDS = 60_000;
const NO_DATA = 'n/a';

export type ReportFields = Record<string, string | number>;

export class DailyReport {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly config: ServiceConfig,
    private readonly stats: RegistryStats,
    private readonly queue: RegistryQueue
  ) {}

  public start(): void {
    this.timer = setInterval(() => {
      void this.sendIfDue();
    }, CHECK_INTERVAL_MILLISECONDS);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  public async getCurrentReport(): Promise<ReportFields> {
    const pendingCount = await this.queue.getPendingCount();
    return this.getReportFields(await this.stats.getSummary(), pendingCount);
  }

  private async sendIfDue(): Promise<void> {
    const newYorkClock = getNewYorkClock(new Date());
    if (newYorkClock.hour !== REPORT_HOUR_IN_NEW_YORK) {
      return;
    }
    try {
      const isFirstToday = await this.stats.claimDailyReport(newYorkClock.day);
      if (!isFirstToday) {
        return;
      }
      const pendingCount = await this.queue.getPendingCount();
      const fields = this.getReportFields(await this.stats.getSummaryAndReset(), pendingCount);
      // Slack never says whether the message got there: the pm2 log keeps the numbers either way.
      console.log(`${LOG_PREFIX} daily report: ${JSON.stringify(fields)}`);
      await new Slack(ALL_TENANTS).info(`${SERVICE_NAME} daily report`, fields, this.config.slackChannel);
    } catch (error) {
      console.error(`${LOG_PREFIX} the daily report was not sent: ${(error as Error).message}`);
    }
  }

  private getReportFields(summary: StatsSummary, pendingCount: number): ReportFields {
    return {
      Service: SERVICE_NAME,
      Requested: summary.requested,
      Finished: summary.finished,
      Failed: summary.failed,
      'In queue now': pendingCount,
      'Average time': summary.averageMilliseconds === undefined ? NO_DATA : this.getReadableDuration(summary.averageMilliseconds),
      Slowest: this.getReadableLookup(summary.slowest),
      Fastest: this.getReadableLookup(summary.fastest),
    };
  }

  private getReadableLookup(lookup: TimedLookup | undefined): string {
    if (!lookup) {
      return NO_DATA;
    }
    const { tenant, ticketId, registryNumber } = lookup.value;
    const registryNumberNote = registryNumber ? `, registry number ${registryNumber}` : '';
    return `${this.getReadableDuration(lookup.score)} (${tenant}, ticket ${ticketId}${registryNumberNote})`;
  }

  private getReadableDuration(milliseconds: number): string {
    const totalSeconds = Math.round(milliseconds / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours) {
      return `${hours} h ${minutes} min ${seconds} s`;
    }
    if (minutes) {
      return `${minutes} min ${seconds} s`;
    }
    return `${seconds} s`;
  }
}
