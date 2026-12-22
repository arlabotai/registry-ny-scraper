import { AppSentry, Slack } from 'arla-core';
import { ServiceConfig } from './config';
import { RegistryJobData } from './types';

const LOG_PREFIX = '[registry-service]';
const SERVICE_NAME = 'Registry NY';
const SENTRY_SERVICE_TAG = 'registry-ny';
const SENTRY_FLUSH_TIMEOUT_MS = 2000;

export interface ServiceFailure {
  error: Error;
  tenant: string;
  ticketId: string;
  registryNumber: string;
  stage: string;
  method: string;
  jobId?: string;
  arlaNotified: boolean;
}

export interface TaggedFailure extends Error {
  tags?: Record<string, string>;
}

export class FailureReporter {
  constructor(private readonly config: ServiceConfig) {}

  public start(): void {
    if (!this.config.isSlackTokenSet) {
      console.warn(`${LOG_PREFIX} Slack alerts are off: SLACK_TOKEN is not set.`);
    }
    if (!this.config.sentryDsn) {
      console.warn(`${LOG_PREFIX} Sentry is off: SENTRY_DSN is not set.`);
      return;
    }
    try {
      // AppSentry.init wants an Express app, which this service does not have: the SDK is started with the same cap arla-core applies.
      AppSentry.module.init({
        dsn: this.config.sentryDsn,
        environment: this.config.environment,
        // Breadcrumbs are the process's console lines and request URLs: with lookups of several tenants running at once they would mix tenants in one event.
        maxBreadcrumbs: 0,
        // The SDK's default keeps the process alive after an unhandled rejection: strict reports it and exits, so pm2 restarts the service.
        integrations: [new AppSentry.module.Integrations.OnUnhandledRejection({ mode: 'strict' })],
        beforeSend: (event) => (AppSentry.underCap() ? event : null),
      });
    } catch (error) {
      console.warn(`${LOG_PREFIX} Sentry did not start, the service runs without it: ${(error as Error).message}`);
    }
  }

  // arla-core's queue reports every failed attempt to Sentry and reads the event's tags from the error itself.
  public getTaggedFailure(thrown: TaggedFailure | string, jobData: RegistryJobData): TaggedFailure {
    const failure: TaggedFailure = thrown instanceof Error ? thrown : new Error(String(thrown));
    failure.tags = {
      service: SENTRY_SERVICE_TAG,
      client: jobData.tenant,
      ticketId: jobData.data.ticketId,
      stage: jobData.stage,
      method: jobData.method,
    };
    return failure;
  }

  // Only ids go out: the job's data and the Registry's answer carry names and are never attached.
  public async report(failure: ServiceFailure): Promise<void> {
    const { error, tenant, ticketId, registryNumber, stage, method, jobId, arlaNotified } = failure;
    await new Slack(tenant).error(
      `${SERVICE_NAME} failed: ${error.message}`,
      {
        Service: SERVICE_NAME,
        Ticket: ticketId,
        'Registry number': registryNumber,
        Stage: `${stage} (${method})`,
        Job: jobId ?? 'unknown',
        'Arla notified': arlaNotified ? 'yes' : 'no',
      },
      this.config.slackChannel
    );
  }

  public async flush(): Promise<void> {
    try {
      await AppSentry.module.flush(SENTRY_FLUSH_TIMEOUT_MS);
    } catch (error) {
      console.warn(`${LOG_PREFIX} Sentry did not flush: ${(error as Error).message}`);
    }
  }
}
