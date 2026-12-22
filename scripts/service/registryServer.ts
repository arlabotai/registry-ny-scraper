import { timingSafeEqual } from 'crypto';
import * as http from 'http';
import { REGISTRY_URL } from '../registry/cli';
import { ServiceConfig } from './config';
import { ConnectionWatchdog } from './connectionWatchdog';
import { DailyReport } from './dailyReport';
import { RegistryQueue } from './registryQueue';
import { RegistryJobData } from './types';

const LOG_PREFIX = '[registry-service]';
const API_KEY_HEADER = 'x-api-key';
const MAX_BODY_BYTES = 1024 * 1024;
const REGISTRY_NY_METHOD = /^registryny$/i;
// A read-only probe: reaches the Registry straight from here, with no watchdog, no VPN move and no log.
const REACH_PATH = '/reach';
const REACH_TIMEOUT_MILLISECONDS = 10_000;

class RequestError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export class RegistryServer {
  private server?: http.Server;

  constructor(
    private readonly config: ServiceConfig,
    private readonly queue: RegistryQueue,
    private readonly dailyReport: DailyReport,
    private readonly connectionWatchdog: ConnectionWatchdog
  ) {}

  public start(): void {
    this.server = http.createServer((request, response) => {
      void this.handle(request, response);
    });
    this.server.listen(this.config.port, () => {
      console.log(`${LOG_PREFIX} listening on port ${this.config.port}.`);
    });
  }

  public async close(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Node 18 keeps idle keep-alive connections open (ngrok holds some), and close() waits for them.
      server.closeIdleConnections();
    });
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      const path = (request.url ?? '').split('?')[0];
      if (request.method === 'GET' && path === '/health') {
        await this.sendHealth(response);
        return;
      }
      if (request.method === 'GET' && path === REACH_PATH) {
        await this.sendReach(request, response);
        return;
      }
      if (request.method === 'POST' && path === '/registry') {
        await this.enqueue(request, response);
        return;
      }
      if (request.method === 'GET' && path === '/stats') {
        await this.sendCurrentReport(request, response);
        return;
      }
      if (request.method === 'GET' && path === '/queue') {
        await this.sendPendingTickets(request, response);
        return;
      }
      this.send(response, 404, { error: 'Not found' });
    } catch (error) {
      const failure = error as Error;
      const status = failure instanceof RequestError ? failure.status : 500;
      if (status === 500) {
        console.error(`${LOG_PREFIX} request failed: ${failure.message}`);
      }
      this.send(response, status, { error: status === 500 ? 'Internal error' : failure.message });
    }
  }

  private async enqueue(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.isAuthorized(request)) {
      throw new RequestError(401, 'Unauthorized');
    }
    // Refused, not queued: arla then leaves the stage as it was instead of showing a lookup in progress that is not running.
    if (this.connectionWatchdog.getIsDown()) {
      throw new RequestError(503, 'The lookup service has no internet connection right now.');
    }
    const jobData = this.getJobData(await this.getBody(request));
    const jobId = await this.queue.add(jobData);
    console.log(`${LOG_PREFIX} job ${jobId} queued: ${jobData.tenant}, ticket ${jobData.data.ticketId}.`);
    this.send(response, 202, { jobId });
  }

  // No detail of the problem here: this route takes no key. Slack and the pm2 log carry it.
  private async sendHealth(response: http.ServerResponse): Promise<void> {
    if (await this.connectionWatchdog.getIsConnected()) {
      this.send(response, 200, { status: 'ok', message: 'Service is running' });
      return;
    }
    this.send(response, 503, {
      status: 'error',
      message: 'No connection: the Registry site cannot be reached and the lookups are stopped until it is back.',
      downSince: this.connectionWatchdog.getDownSince()?.toISOString(),
    });
  }

  // Answers only whether the Registry answers right now, from a request made here. It touches nothing else:
  // no watchdog, no VPN rotation, no connection-failure log. Any HTTP response counts as reachable.
  private async sendReach(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.isAuthorized(request)) {
      throw new RequestError(401, 'Unauthorized');
    }
    const startedAt = Date.now();
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), REACH_TIMEOUT_MILLISECONDS);
    try {
      const registryResponse = await fetch(REGISTRY_URL, { signal: abortController.signal, redirect: 'manual' });
      await registryResponse.body?.cancel();
      this.send(response, 200, {
        url: REGISTRY_URL,
        reachable: true,
        status: registryResponse.status,
        milliseconds: Date.now() - startedAt,
      });
    } catch (error) {
      const failure = error as { message?: string; cause?: { code?: string; message?: string } };
      const reason = abortController.signal.aborted
        ? `no answer in ${Math.round(REACH_TIMEOUT_MILLISECONDS / 1000)} s`
        : failure.cause?.code ?? failure.cause?.message ?? failure.message ?? String(error);
      this.send(response, 200, {
        url: REGISTRY_URL,
        reachable: false,
        error: reason,
        milliseconds: Date.now() - startedAt,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async sendCurrentReport(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.isAuthorized(request)) {
      throw new RequestError(401, 'Unauthorized');
    }
    this.send(response, 200, await this.dailyReport.getCurrentReport());
  }

  private async sendPendingTickets(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.isAuthorized(request)) {
      throw new RequestError(401, 'Unauthorized');
    }
    this.send(response, 200, await this.queue.getPendingTicketIdsByTenant());
  }

  private getJobData(body: string): RegistryJobData {
    const { tenant, stage, method, data, bucketName, webhook } = this.getPayload(body);
    if (!tenant || !bucketName || !data?.ticketId) {
      throw new RequestError(400, 'tenant, bucketName and data.ticketId are required.');
    }
    if (!REGISTRY_NY_METHOD.test(String(method))) {
      throw new RequestError(400, `Method "${method}" is not served here: only registryNy.`);
    }
    if (Number.isNaN(parseInt(String(data.number ?? ''), 10))) {
      throw new RequestError(400, 'data.number must start with digits.');
    }
    if (!this.isHttpUrl(webhook)) {
      throw new RequestError(400, 'webhook must be an http(s) URL.');
    }

    return {
      tenant,
      stage: stage ?? 'Registry',
      method: String(method),
      data: { ticketId: data.ticketId, number: String(data.number), applicantData: data.applicantData },
      bucketName,
      webhook: String(webhook),
    };
  }

  private getPayload(body: string): Partial<RegistryJobData> {
    try {
      return (JSON.parse(body) as Partial<RegistryJobData> | null) ?? {};
    } catch (error) {
      throw new RequestError(400, 'The body is not valid JSON.');
    }
  }

  private async getBody(request: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    for await (const chunk of request) {
      const buffer = chunk as Buffer;
      receivedBytes += buffer.length;
      if (receivedBytes > MAX_BODY_BYTES) {
        throw new RequestError(413, 'The body is too large.');
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf-8');
  }

  private isAuthorized(request: http.IncomingMessage): boolean {
    const received = Buffer.from(String(request.headers[API_KEY_HEADER] ?? ''));
    const expected = Buffer.from(this.config.apiKey);
    return received.length === expected.length && timingSafeEqual(received, expected);
  }

  private isHttpUrl(value: string | undefined): boolean {
    try {
      return /^https?:$/.test(new URL(String(value)).protocol);
    } catch (error) {
      return false;
    }
  }

  private send(response: http.ServerResponse, status: number, payload: object): void {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(payload));
  }
}
