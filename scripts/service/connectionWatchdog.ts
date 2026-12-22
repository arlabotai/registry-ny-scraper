import { promises as dns } from 'dns';
import { EventEmitter, once } from 'events';
import { setTimeout as pause } from 'timers/promises';
import { Slack } from 'arla-core';
import { REGISTRY_URL } from '../registry/cli';
import { ServiceConfig } from './config';
import type { ConnectionFailureLog } from './connectionFailureLog';
import type { SurfsharkController } from './surfshark';

const LOG_PREFIX = '[registry-service]';
const SERVICE_NAME = 'Registry NY';
// The connection is the PC's, not an agency's: Slack's "Client" field says so instead of naming one.
const ALL_TENANTS = 'all';
export const REGISTRY_HOST = 'healthapps.health.ny.gov';
// A neutral address that answers with no content: the check is not one more request to the Registry.
export const REACHABILITY_URL = 'https://www.gstatic.com/generate_204';
// A check that passed stands for this long: the lookups of a burst share it instead of checking one each.
const HEALTHY_FOR_MILLISECONDS = 60_000;
// A name server that stays silent this long fails the check even when a second one answers after it.
const NAME_SERVER_TIMEOUT_MILLISECONDS = 5_000;
// A failed check is taken again before the lookups are stopped: one slow answer is not an outage.
const RECHECK_AFTER_MILLISECONDS = 5_000;
const RECHECK_EVERY_WHILE_DOWN_MILLISECONDS = 60_000;

const CONNECTION_BACK_EVENT = 'connectionBack';
const FAILURE_SOURCE = 'connection check';

interface FetchFailure extends Error {
  cause?: NodeJS.ErrnoException;
}

/**
 * Checks, right before a lookup, that the PC (through the VPN, when one is on) can still reach the Registry. When the Registry
 * does not answer, nothing is restarted: the lookups stop, Slack is told once, and a check a minute later waits for the
 * connection to come back. A lookup that asks meanwhile is held here, and with it its place in the worker. What it knows is this
 * process's view of its own connection, so it lives in memory: a restart of the service starts over.
 */
export class ConnectionWatchdog extends EventEmitter {
  private pendingCheck?: Promise<void>;
  private recoveryTimer?: NodeJS.Timeout;
  private isCheckingRecovery = false;
  private healthyUntil = 0;
  private downSince?: number;
  private outageProblem?: string;

  constructor(
    private readonly config: ServiceConfig,
    private readonly surfshark: SurfsharkController,
    private readonly connectionFailureLog: ConnectionFailureLog
  ) {
    super();
  }

  public getIsDown(): boolean {
    return this.downSince !== undefined;
  }

  public getDownSince(): Date | undefined {
    return this.downSince === undefined ? undefined : new Date(this.downSince);
  }

  /** Checks now, unless a check passed in the last minute: whoever asks gets the connection as it is, not as the last lookup saw it. */
  public async getIsConnected(): Promise<boolean> {
    await this.checkIfDue();
    return !this.getIsDown();
  }

  /** Resolves when the connection works: right away most of the time, and only once it is back while it is down. Never rejects. */
  public async waitForConnection(): Promise<void> {
    await this.checkIfDue();
    if (this.getIsDown()) {
      await once(this, CONNECTION_BACK_EVENT);
    }
  }

  public stop(): void {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
    }
  }

  private async checkIfDue(): Promise<void> {
    if (this.getIsDown() || Date.now() < this.healthyUntil) {
      return;
    }
    // The lookups that start together wait for one check, not one each.
    if (!this.pendingCheck) {
      this.pendingCheck = this.checkConnection();
    }
    await this.pendingCheck;
  }

  private async checkConnection(): Promise<void> {
    try {
      const problem = await this.getConfirmedProblem();
      if (problem) {
        this.handleDown(problem);
        return;
      }
      this.healthyUntil = Date.now() + HEALTHY_FOR_MILLISECONDS;
    } catch (error) {
      console.error(`${LOG_PREFIX} the connection check itself failed, the lookups go ahead: ${(error as Error).message}`);
    } finally {
      this.pendingCheck = undefined;
    }
  }

  private async checkRecovery(): Promise<void> {
    if (this.isCheckingRecovery) {
      return;
    }
    this.isCheckingRecovery = true;
    try {
      const problem = await this.getProblem();
      if (!problem) {
        this.handleUp();
      }
    } catch (error) {
      console.error(`${LOG_PREFIX} the connection check itself failed: ${(error as Error).message}`);
    } finally {
      this.isCheckingRecovery = false;
    }
  }

  private handleDown(problem: string): void {
    this.downSince = Date.now();
    this.outageProblem = problem;
    console.warn(`${LOG_PREFIX} no connection, the lookups stop until it is back: ${problem}`);
    this.recoveryTimer = setInterval(() => {
      void this.checkRecovery();
    }, RECHECK_EVERY_WHILE_DOWN_MILLISECONDS);
    void this.alertDown(problem);
    void this.recordFailureAndRotateVpn(problem);
  }

  // The record describes the exit that failed, so it is taken before Surfshark moves to another city.
  // With Surfshark on, a dead exit is fixed by moving to another city instead of waiting it out.
  private async recordFailureAndRotateVpn(problem: string): Promise<void> {
    await this.connectionFailureLog.record({ source: FAILURE_SOURCE, problem });
    await this.tryRotateVpn();
  }

  // Rotates through the US cities once, rechecking after each switch, and stops as soon as one restores the connection.
  // The city it lands on is left connected. If every city fails, the interval above keeps rechecking and retrying later.
  private async tryRotateVpn(): Promise<void> {
    if (!this.surfshark.isEnabled()) {
      return;
    }
    for (let index = 0; index < this.surfshark.getCityCount(); index++) {
      if (!this.getIsDown()) {
        return;
      }
      try {
        const city = await this.surfshark.connectToNextCity();
        console.log(`${LOG_PREFIX} Surfshark moved to ${city}, rechecking the connection...`);
        const problem = await this.getProblem();
        if (!problem) {
          this.handleUp();
          return;
        }
        console.warn(`${LOG_PREFIX} still no connection on ${city}: ${problem}`);
      } catch (error) {
        console.warn(`${LOG_PREFIX} could not switch Surfshark city: ${(error as Error).message}`);
      }
    }
    console.warn(`${LOG_PREFIX} every US city was tried and none restored the connection; the lookups stay stopped.`);
  }

  private handleUp(): void {
    const { downSince, outageProblem } = this;
    if (downSince === undefined || outageProblem === undefined) {
      return;
    }
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
    }
    this.downSince = undefined;
    this.outageProblem = undefined;
    this.healthyUntil = Date.now() + HEALTHY_FOR_MILLISECONDS;
    const minutesDown = Math.round((Date.now() - downSince) / 60_000);
    console.log(`${LOG_PREFIX} the connection is back after ${minutesDown} min: the lookups go on.`);
    this.emit(CONNECTION_BACK_EVENT);
    void this.alertUp(outageProblem, minutesDown);
  }

  private async getConfirmedProblem(): Promise<string | undefined> {
    const problem = await this.getProblem();
    if (!problem) {
      return undefined;
    }
    await pause(RECHECK_AFTER_MILLISECONDS);
    return this.getProblem();
  }

  private async getProblem(): Promise<string | undefined> {
    const registryProblem = await this.getRegistryProblem();
    if (!registryProblem) {
      return undefined;
    }
    return (await this.getNameResolutionProblem()) ?? (await this.getReachabilityProblem()) ?? registryProblem;
  }

  // The Registry itself is the connection that matters: a slow name server is not an outage when the site still answers.
  // Any response — even the Registry's own "unable to verify" block page — means the exit reaches it, so the lookups may go ahead.
  private async getRegistryProblem(): Promise<string | undefined> {
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), this.config.connectionSlowMilliseconds);
    try {
      const response = await fetch(REGISTRY_URL, { signal: abortController.signal, redirect: 'manual' });
      await response.body?.cancel();
      return undefined;
    } catch (error) {
      if (abortController.signal.aborted) {
        return `no answer from the Registry in ${Math.round(this.config.connectionSlowMilliseconds / 1000)} s`;
      }
      const failure = error as FetchFailure;
      return `the Registry is not reachable (${failure.cause?.code ?? failure.message})`;
    } finally {
      clearTimeout(timeout);
    }
  }

  // Asks the name servers directly: the system's own cache would keep answering for a while after they stop.
  // A slow answer is not a failure — only an answer that never comes is.
  private async getNameResolutionProblem(): Promise<string | undefined> {
    const resolver = new dns.Resolver({ timeout: NAME_SERVER_TIMEOUT_MILLISECONDS, tries: 1 });
    try {
      await resolver.resolve4(REGISTRY_HOST);
      return undefined;
    } catch (error) {
      return `${REGISTRY_HOST} does not resolve (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`;
    }
  }

  private async getReachabilityProblem(): Promise<string | undefined> {
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), this.config.connectionSlowMilliseconds);
    try {
      await fetch(REACHABILITY_URL, { signal: abortController.signal });
      return undefined;
    } catch (error) {
      if (abortController.signal.aborted) {
        return `no answer from the internet in ${Math.round(this.config.connectionSlowMilliseconds / 1000)} s`;
      }
      const failure = error as FetchFailure;
      return `the internet is not reachable (${failure.cause?.code ?? failure.message})`;
    } finally {
      clearTimeout(timeout);
    }
  }

  // Never awaited, as the other alert: with the connection down Slack's own request has no deadline, and the checks would wait on it.
  private async alertDown(problem: string): Promise<void> {
    try {
      await new Slack(ALL_TENANTS).error(
        `${SERVICE_NAME}: the office PC has no connection, the lookups are stopped until it is back`,
        { Service: SERVICE_NAME, Problem: problem },
        this.config.slackChannel
      );
    } catch (error) {
      console.error(`${LOG_PREFIX} the Slack alert was not sent: ${(error as Error).message}`);
    }
  }

  // Carries the problem too: the alert of the outage itself rarely gets out while the connection is down.
  private async alertUp(problem: string, minutesDown: number): Promise<void> {
    try {
      await new Slack(ALL_TENANTS).success(
        `${SERVICE_NAME}: the office PC's connection is back, the lookups go on`,
        { Service: SERVICE_NAME, Problem: problem, 'Minutes down': minutesDown },
        this.config.slackChannel
      );
    } catch (error) {
      console.error(`${LOG_PREFIX} the Slack alert was not sent: ${(error as Error).message}`);
    }
  }
}
