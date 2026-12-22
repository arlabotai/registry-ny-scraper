import { CacheFactory, CacheService } from 'arla-core';
import Redis from 'ioredis';
import { ServiceConfig } from './config';

const LOG_PREFIX = '[registry-service]';
const CACHE_MODULE = 'registry-ny';
const CACHE_NAME = 'stats';
const REQUESTED_KEY = 'requested';
const FAILED_KEY = 'failed';
const FINISHED_KEY = 'finished';
const REPORT_CLAIM_EXPIRY_SECONDS = 7 * 24 * 60 * 60;

export interface FinishedLookup {
  tenant: string;
  ticketId: string;
  // Missing on the lookups counted before the number was kept.
  registryNumber?: string;
  jobId: string;
}

export interface TimedLookup {
  value: FinishedLookup;
  score: number;
}

export interface StatsSummary {
  requested: number;
  finished: number;
  failed: number;
  averageMilliseconds?: number;
  slowest?: TimedLookup;
  fastest?: TimedLookup;
}

// The counters live in Redis, next to the queue: a restart of the service keeps the day's numbers.
export class RegistryStats {
  private readonly cache: CacheService;

  constructor(config: ServiceConfig) {
    const redis = new Redis(config.redis);
    redis.on('error', (error) => {
      console.error(`${LOG_PREFIX} stats redis error: ${error.message}`);
    });
    this.cache = new CacheFactory(CACHE_MODULE, redis).create(CACHE_NAME);
  }

  public async addRequested(): Promise<void> {
    try {
      await this.cache.incr(REQUESTED_KEY);
    } catch (error) {
      this.logNotSaved(REQUESTED_KEY, error as Error);
    }
  }

  public async addFailed(): Promise<void> {
    try {
      await this.cache.incr(FAILED_KEY);
    } catch (error) {
      this.logNotSaved(FAILED_KEY, error as Error);
    }
  }

  // A sorted set by duration: the fastest and the slowest lookup are its two ends, and no two jobs finishing at once overwrite each other.
  public async addFinished(lookup: FinishedLookup, durationMilliseconds: number): Promise<void> {
    try {
      await this.cache.zadd(FINISHED_KEY, [durationMilliseconds, lookup]);
    } catch (error) {
      this.logNotSaved(FINISHED_KEY, error as Error);
    }
  }

  public async getSummary(): Promise<StatsSummary> {
    const [requested, failed, finishedLookups] = await Promise.all([
      this.cache.get<number | null>(REQUESTED_KEY),
      this.cache.get<number | null>(FAILED_KEY),
      this.cache.zrangeByScore<FinishedLookup>(FINISHED_KEY, true),
    ]);
    const summary: StatsSummary = { requested: Number(requested ?? 0), finished: finishedLookups.length, failed: Number(failed ?? 0) };
    if (!finishedLookups.length) {
      return summary;
    }

    const totalMilliseconds = finishedLookups.reduce((total, lookup) => total + lookup.score, 0);
    return {
      ...summary,
      averageMilliseconds: totalMilliseconds / finishedLookups.length,
      fastest: finishedLookups[0],
      slowest: finishedLookups[finishedLookups.length - 1],
    };
  }

  // Read and cleared back to back, before the report goes out: a lookup that ends while Slack is slow counts for the next report.
  public async getSummaryAndReset(): Promise<StatsSummary> {
    const summary = await this.getSummary();
    await this.cache.del(REQUESTED_KEY, FAILED_KEY, FINISHED_KEY);
    return summary;
  }

  // Only the first caller of a day gets true: a restart of the service at report time never sends the report twice.
  public async claimDailyReport(day: string): Promise<boolean> {
    const isClaimed = await this.cache.setIfNotExist(`report:${day}`, new Date().toISOString(), REPORT_CLAIM_EXPIRY_SECONDS);
    return Boolean(isClaimed);
  }

  // A number that is not saved only makes the daily report short: it never fails the lookup it counts.
  private logNotSaved(counter: string, error: Error): void {
    console.error(`${LOG_PREFIX} stats: "${counter}" was not saved: ${error.message}`);
  }
}
