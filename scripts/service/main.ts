import 'reflect-metadata';
import { getServiceConfig } from './config';
import { ConnectionDiagnostics } from './connectionDiagnostics';
import { ConnectionFailureLog } from './connectionFailureLog';
import { ConnectionWatchdog } from './connectionWatchdog';
import { DailyReport } from './dailyReport';
import { FailureReporter } from './failureReporter';
import { RegistryFileStore } from './registryFileStore';
import { RegistryNyLookup } from './registryNyLookup';
import { RegistryQueue } from './registryQueue';
import { RegistryServer } from './registryServer';
import { RegistryStats } from './registryStats';
import { SurfsharkController } from './surfshark';
import { WebhookSender } from './webhookSender';

const LOG_PREFIX = '[registry-service]';
const PM2_SHUTDOWN_MESSAGE = 'shutdown';

class RegistryService {
  private readonly queue: RegistryQueue;
  private readonly server: RegistryServer;
  private readonly failureReporter: FailureReporter;
  private readonly dailyReport: DailyReport;
  private readonly connectionWatchdog: ConnectionWatchdog;
  private readonly connectionFailureLog: ConnectionFailureLog;
  private isStopping = false;

  constructor() {
    const config = getServiceConfig(process.env);
    this.failureReporter = new FailureReporter(config);
    const stats = new RegistryStats(config);
    // One Surfshark controller shared by the watchdog and the lookups: they rotate the same round-robin and never switch at once.
    const surfshark = new SurfsharkController(config.surfshark);
    this.connectionFailureLog = new ConnectionFailureLog(config, new ConnectionDiagnostics(config, surfshark));
    this.connectionWatchdog = new ConnectionWatchdog(config, surfshark, this.connectionFailureLog);
    this.queue = new RegistryQueue(
      config,
      new RegistryNyLookup(config, surfshark, this.connectionFailureLog),
      new RegistryFileStore(config),
      new WebhookSender(config),
      this.failureReporter,
      stats,
      this.connectionWatchdog
    );
    this.dailyReport = new DailyReport(config, stats, this.queue);
    this.server = new RegistryServer(config, this.queue, this.dailyReport, this.connectionWatchdog);
  }

  public start(): void {
    this.failureReporter.start();
    this.queue.startWorker();
    this.server.start();
    this.dailyReport.start();
    process.once('SIGINT', () => {
      void this.stop();
    });
    process.once('SIGTERM', () => {
      void this.stop();
    });
    // Windows has no signals: pm2 sends this message instead when the app has shutdown_with_message.
    process.on('message', (message) => {
      if (message === PM2_SHUTDOWN_MESSAGE) {
        void this.stop();
      }
    });
  }

  // Waits for the lookups in flight; one cut short by pm2's kill_timeout is taken again by the queue after the restart.
  private async stop(): Promise<void> {
    if (this.isStopping) {
      return;
    }
    this.isStopping = true;
    console.log(`${LOG_PREFIX} stopping...`);
    try {
      this.dailyReport.stop();
      this.connectionWatchdog.stop();
      this.connectionFailureLog.stop();
      await this.server.close();
      await this.queue.close();
      await this.failureReporter.flush();
    } catch (error) {
      console.error(`${LOG_PREFIX} did not stop cleanly: ${(error as Error).message}`);
    }
    process.exit(0);
  }
}

new RegistryService().start();
