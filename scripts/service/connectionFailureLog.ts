import { promises as dns } from 'dns';
import * as fs from 'fs';
import * as path from 'path';
import { setTimeout as pause } from 'timers/promises';
import { Slack } from 'arla-core';
import { ensureDir, OUTPUT_DIR } from '../shared/output';
import { ServiceConfig } from './config';
import { ConnectionDiagnostics, ConnectionSnapshot } from './connectionDiagnostics';

const LOG_PREFIX = '[registry-service]';
const SERVICE_NAME = 'Registry NY';
// The connection is the PC's, not an agency's: Slack's "Client" field says so instead of naming one.
const ALL_TENANTS = 'all';
const LOG_DIRECTORY = path.join(OUTPUT_DIR, 'logs');
const LOG_FILE_PREFIX = 'connection-failures';
const NAME_RESOLUTION_FAILURE = /(ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_DNS_|ENOTFOUND|EAI_AGAIN|does not resolve|unable to resolve)/i;
const SLACK_HOST = 'slack.com';
const SLACK_HOST_LIMIT_MILLISECONDS = 5_000;
// A lookup that goes through every city fails once per city: Slack gets one alert for the lot, the file keeps each one.
const ALERT_GAP_MILLISECONDS = 5 * 60_000;
const ALERT_RETRY_MILLISECONDS = 60_000;
const MAX_UNSENT_FAILURES = 100;
const MAX_FAILURES_LISTED = 15;
const MAX_DETAIL_CHARACTERS = 3_000;
const UNKNOWN = 'unknown';

export interface ConnectionFailure {
  source: string;
  problem: string;
  ticketId?: string;
  registryNumber?: string;
  attempt?: number;
}

interface RecordedFailure {
  failure: ConnectionFailure;
  logFile: string;
  snapshot: ConnectionSnapshot;
}

/**
 * Keeps what the PC's connection looked like each time it could not reach the Registry: a block in the day's file under
 * output/logs, and an alert in Slack. With the connection down Slack is out of reach too, so the alerts wait in memory for
 * the connection to come back; the file is the record that survives a restart.
 */
export class ConnectionFailureLog {
  private readonly unsentFailures: RecordedFailure[] = [];
  private lastAlertAt = 0;
  private alertTimer?: NodeJS.Timeout;

  constructor(private readonly config: ServiceConfig, private readonly diagnostics: ConnectionDiagnostics) {}

  /** Call it before the VPN moves: the snapshot describes the exit that failed. Never rejects. */
  public async record(failure: ConnectionFailure): Promise<void> {
    try {
      const snapshot = await this.diagnostics.getSnapshot();
      const recorded: RecordedFailure = { failure, snapshot, logFile: this.getLogFile(snapshot) };
      this.appendToFile(recorded);
      this.unsentFailures.push(recorded);
      if (this.unsentFailures.length > MAX_UNSENT_FAILURES) {
        this.unsentFailures.shift();
      }
      // Not awaited: a lookup waits on this method before it moves the VPN and retries, and Slack is not worth that wait.
      void this.sendAlertIfDue();
    } catch (error) {
      console.error(`${LOG_PREFIX} the connection failure was not recorded: ${(error as Error).message}`);
    }
  }

  /** The lookup meets every kind of error: only a name-resolution failure deserves a snapshot, so the rest are dropped. */
  public async recordIfNameResolutionFailure(failure: ConnectionFailure): Promise<void> {
    if (!NAME_RESOLUTION_FAILURE.test(failure.problem)) {
      return;
    }
    await this.record(failure);
  }

  public stop(): void {
    this.stopAlertTimer();
  }

  private appendToFile(recorded: RecordedFailure): void {
    ensureDir(LOG_DIRECTORY);
    const block = `===== ${this.getSummaryLine(recorded)} =====\n${JSON.stringify(recorded, null, 2)}\n\n`;
    fs.appendFileSync(recorded.logFile, block, 'utf-8');
    console.warn(`${LOG_PREFIX} connection failure written to ${recorded.logFile}`);
  }

  private async sendAlertIfDue(): Promise<void> {
    if (!this.unsentFailures.length) {
      this.stopAlertTimer();
      return;
    }
    const isInsideGap = Date.now() - this.lastAlertAt < ALERT_GAP_MILLISECONDS;
    if (isInsideGap || !(await this.getIsSlackResolvable())) {
      this.startAlertTimer();
      return;
    }
    const failures = this.unsentFailures.splice(0);
    if (!failures.length) {
      return;
    }
    this.lastAlertAt = Date.now();
    this.stopAlertTimer();
    await this.sendAlert(failures);
  }

  private async sendAlert(failures: RecordedFailure[]): Promise<void> {
    try {
      await new Slack(ALL_TENANTS).error(this.getAlertText(failures), this.getAlertFields(failures), this.config.slackChannel);
    } catch (error) {
      console.error(`${LOG_PREFIX} the Slack alert was not sent: ${(error as Error).message}`);
    }
  }

  private async getIsSlackResolvable(): Promise<boolean> {
    try {
      const address = await Promise.race([dns.lookup(SLACK_HOST), pause(SLACK_HOST_LIMIT_MILLISECONDS, undefined)]);
      return Boolean(address);
    } catch {
      return false;
    }
  }

  private getAlertText(failures: RecordedFailure[]): string {
    const listed = failures.slice(0, MAX_FAILURES_LISTED).map((recorded) => `• ${this.getSummaryLine(recorded)}`);
    if (failures.length > MAX_FAILURES_LISTED) {
      listed.push(`• and ${failures.length - MAX_FAILURES_LISTED} more, all of them in the file`);
    }
    const detail = JSON.stringify(failures[0], null, 2).slice(0, MAX_DETAIL_CHARACTERS);
    return [`${SERVICE_NAME}: the PC could not reach the Registry`, ...listed, 'First failure in full:', `\`\`\`\n${detail}\n\`\`\``].join('\n');
  }

  private getAlertFields(failures: RecordedFailure[]): Record<string, string | number> {
    const { failure, snapshot, logFile } = failures[0];
    const { publicAddress } = snapshot;
    const location = [publicAddress.city, publicAddress.region, publicAddress.country].filter(Boolean).join(', ');
    return {
      Service: SERVICE_NAME,
      Failures: failures.length,
      Problem: failure.problem,
      'Seen by': failure.source,
      Ticket: failure.ticketId ?? 'none',
      'Registry number': failure.registryNumber ?? 'none',
      'New York time': `${snapshot.newYorkDay} ${snapshot.newYorkTime}`,
      'VPN city': this.getVpnCity(snapshot),
      'Public IP': publicAddress.ip ?? UNKNOWN,
      'IP location': location || UNKNOWN,
      'IP owner': publicAddress.organization ?? UNKNOWN,
      'Name servers': snapshot.nameServers.join(', ') || UNKNOWN,
      'Log file': logFile,
    };
  }

  private getSummaryLine(recorded: RecordedFailure): string {
    const { failure, snapshot } = recorded;
    const seenBy = failure.ticketId
      ? `${failure.source}, ticket ${failure.ticketId}, registry number ${failure.registryNumber ?? UNKNOWN}, attempt ${failure.attempt ?? 1}`
      : failure.source;
    return [
      `${snapshot.newYorkDay} ${snapshot.newYorkTime} New York`,
      `VPN city: ${this.getVpnCity(snapshot)}`,
      `public IP: ${snapshot.publicAddress.ip ?? UNKNOWN}`,
      seenBy,
      failure.problem,
    ].join(' | ');
  }

  // The service only knows the city it asked Surfshark for: one picked by hand in the app is not seen.
  private getVpnCity(snapshot: ConnectionSnapshot): string {
    if (!snapshot.vpn.enabled) {
      return 'Surfshark rotation is off';
    }
    return snapshot.vpn.lastRequestedCity ?? 'not switched by the service yet';
  }

  private getLogFile(snapshot: ConnectionSnapshot): string {
    return path.join(LOG_DIRECTORY, `${LOG_FILE_PREFIX}-${snapshot.newYorkDay}.log`);
  }

  private startAlertTimer(): void {
    if (this.alertTimer) {
      return;
    }
    this.alertTimer = setInterval(() => {
      void this.sendAlertIfDue();
    }, ALERT_RETRY_MILLISECONDS);
  }

  private stopAlertTimer(): void {
    if (this.alertTimer) {
      clearInterval(this.alertTimer);
      this.alertTimer = undefined;
    }
  }
}
