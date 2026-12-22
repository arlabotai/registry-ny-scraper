import { createHash } from 'crypto';
import { QueueFactory, QueueService } from 'arla-core';
import { Job, QueueScheduler, Worker } from 'bullmq';
import Redis from 'ioredis';
import { ServiceConfig } from './config';
import { ConnectionWatchdog } from './connectionWatchdog';
import { FailureReporter, TaggedFailure } from './failureReporter';
import { RegistryFileStore } from './registryFileStore';
import { RegistryNyLookup } from './registryNyLookup';
import { RegistryStats } from './registryStats';
import { RegistryJobData, RegistryNyOutput } from './types';
import { WebhookSender } from './webhookSender';

const LOG_PREFIX = '[registry-service]';
const QUEUE_NAME = 'registry-ny';
const QUEUE_COMPANY = 'registry-ny';
const JOB_NAME = 'registryNy';
const RETRY_DELAY_MS = 60_000;
const LOCK_DURATION_MS = 60_000;
// A restart cuts the lookups in flight: each one may be cut this many times before it is dropped.
const MAX_STALLED_COUNT = 5;

export class RegistryQueue {
  private readonly queue: QueueService;
  private worker?: Worker<RegistryJobData>;

  constructor(
    private readonly config: ServiceConfig,
    private readonly lookup: RegistryNyLookup,
    private readonly fileStore: RegistryFileStore,
    private readonly webhookSender: WebhookSender,
    private readonly failureReporter: FailureReporter,
    private readonly stats: RegistryStats,
    private readonly connectionWatchdog: ConnectionWatchdog
  ) {
    const redis = new Redis({ ...this.config.redis, maxRetriesPerRequest: null });
    redis.on('error', (error) => {
      console.error(`${LOG_PREFIX} redis error: ${error.message}`);
    });
    this.queue = new QueueFactory('', QUEUE_COMPANY, redis, QUEUE_COMPANY).create(QUEUE_NAME);
    // Without a listener a Redis hiccup is an unhandled 'error' event and takes the process down.
    this.queue.on('error', (error) => {
      console.error(`${LOG_PREFIX} queue error: ${error.message}`);
    });
  }

  public async add(jobData: RegistryJobData): Promise<string | undefined> {
    const job = await this.queue.add<RegistryJobData>(JOB_NAME, jobData, {
      attempts: this.config.maxAttempts,
      backoff: { type: 'exponential', delay: RETRY_DELAY_MS },
      // The api sends a run again when its answer is late: an id that already waits or runs is not added twice.
      jobId: this.getRunId(jobData),
    });
    await this.stats.addRequested();
    return job.id;
  }

  public async getPendingCount(): Promise<number> {
    const pendingJobs = await this.getPendingJobs();
    return pendingJobs.length;
  }

  public async getPendingTicketIdsByTenant(): Promise<Record<string, string[]>> {
    // A Map, not a plain object: a tenant named like something every object already has ("constructor") would break the grouping.
    const ticketIdsByTenant = new Map<string, string[]>();
    for (const job of await this.getPendingJobs()) {
      const { tenant } = job.data;
      const ticketIds = ticketIdsByTenant.get(tenant) ?? [];
      ticketIds.push(job.data.data.ticketId);
      ticketIdsByTenant.set(tenant, ticketIds);
    }
    return Object.fromEntries(ticketIdsByTenant);
  }

  public startWorker(): void {
    this.startScheduler();
    this.worker = this.queue.addWorker((job) => this.process(job), {
      concurrency: this.config.concurrency,
      lockDuration: LOCK_DURATION_MS,
    });
    this.worker.on('error', (error) => {
      console.error(`${LOG_PREFIX} worker error: ${error.message}`);
    });
    this.worker.on('failed', (job, failure) => {
      void this.reportFailure(job, failure);
    });
    console.log(`${LOG_PREFIX} worker started: ${this.config.concurrency} lookup(s) at a time.`);
  }

  // A lookup held for the connection never ends on its own: with the connection down the worker is not waited for, and the
  // lookups it leaves behind are taken again by the queue after the restart.
  public async close(): Promise<void> {
    await this.worker?.close(this.connectionWatchdog.getIsDown());
  }

  // arla-core's own scheduler drops a lookup the second time a restart cuts it, with no answer to the webhook, and its limit can't be set from QueueService.
  private startScheduler(): void {
    const scheduler = new QueueScheduler(QUEUE_NAME, {
      connection: { ...this.config.redis, maxRetriesPerRequest: null },
      maxStalledCount: MAX_STALLED_COUNT,
    });
    scheduler.on('error', (error) => {
      console.error(`${LOG_PREFIX} scheduler error: ${error.message}`);
    });
    scheduler.on('failed', (jobId, failure) => {
      console.error(`${LOG_PREFIX} job ${jobId} was dropped without an answer to its webhook: ${failure.message}`);
    });
  }

  private async process(job: Job<RegistryJobData>): Promise<void> {
    const { tenant, webhook } = job.data;
    const { ticketId, number: registryNumber } = job.data.data;
    console.log(`${LOG_PREFIX} job ${job.id} started: ${tenant}, ticket ${ticketId}, attempt ${job.attemptsMade}.`);
    try {
      // With no connection every lookup the worker takes is held here, so the worker fills up and the rest stay in the queue.
      // The worker is not paused: a paused worker drops a job it had already taken, and the queue only gets it back as a stalled one.
      await this.connectionWatchdog.waitForConnection();
      const output = await this.getDeliverableOutput(job);
      await this.webhookSender.send(webhook, { result: output });
      const millisecondsSinceRequested = Date.now() - job.timestamp;
      await this.stats.addFinished({ tenant, ticketId, registryNumber, jobId: String(job.id) }, millisecondsSinceRequested);
      console.log(`${LOG_PREFIX} job ${job.id} done: ${tenant}, ticket ${ticketId}${output.data.error ? `, answered "${output.data.error}"` : ''}.`);
    } catch (error) {
      throw this.failureReporter.getTaggedFailure(error as TaggedFailure | string, job.data);
    }
  }

  // Each finished step is kept on the job: a retry caused by S3 or by the webhook never searches the Registry again.
  private async getDeliverableOutput(job: Job<RegistryJobData>): Promise<RegistryNyOutput> {
    const output = job.data.output ?? (await this.getStoredLookupOutput(job));
    if (!job.data.printableVersion) {
      return output;
    }
    return this.getOutputWithUploadedFile(job, output, job.data.printableVersion);
  }

  private async getStoredLookupOutput(job: Job<RegistryJobData>): Promise<RegistryNyOutput> {
    const { output, printableVersion } = await this.lookup.getOutcome(job.data.data);
    await job.update({ ...job.data, output, printableVersion: printableVersion?.toString('base64') });
    return output;
  }

  private async getOutputWithUploadedFile(job: Job<RegistryJobData>, output: RegistryNyOutput, printableVersion: string): Promise<RegistryNyOutput> {
    const number = output.data.number ?? job.data.data.number;
    const file = await this.fileStore.upload(job.data.bucketName, output.ticketId, number, Buffer.from(printableVersion, 'base64'));
    const outputWithFile: RegistryNyOutput = { ...output, file };
    await job.update({ ...job.data, output: outputWithFile, printableVersion: undefined });
    return outputWithFile;
  }

  // A job only gets `finishedOn` when no attempt is left.
  private async reportFailure(job: Job<RegistryJobData> | undefined, failure: Error): Promise<void> {
    if (!job) {
      return;
    }
    const { tenant, webhook, stage, method } = job.data;
    const { ticketId, number: registryNumber } = job.data.data;
    const isLastAttempt = Boolean(job.finishedOn);
    console.error(`${LOG_PREFIX} job ${job.id} failed${isLastAttempt ? ' for good' : ', it will be retried'}: ${tenant}, ticket ${ticketId}: ${failure.message}`);
    if (!isLastAttempt) {
      return;
    }

    await this.stats.addFailed();
    let arlaNotified = true;
    try {
      await this.webhookSender.send(webhook, { error: failure.message });
    } catch (error) {
      arlaNotified = false;
      console.error(`${LOG_PREFIX} job ${job.id}: the failure was not delivered to the webhook: ${(error as Error).message}`);
    }
    await this.failureReporter.report({ error: failure, tenant, ticketId, registryNumber, stage, method, jobId: job.id, arlaNotified });
  }

  private getRunId(jobData: RegistryJobData): string {
    return createHash('sha256').update(`${jobData.tenant}|${jobData.webhook}`).digest('hex');
  }

  // Pending is every lookup that has not ended: the ones waiting, the ones running and the ones waiting to be retried.
  private async getPendingJobs(): Promise<Job<RegistryJobData>[]> {
    const pendingJobs: Job<RegistryJobData>[] = await this.queue.getJobs(['waiting', 'active', 'delayed']);
    // A job that is removed while the list is read comes back empty.
    return pendingJobs.filter(Boolean);
  }
}
