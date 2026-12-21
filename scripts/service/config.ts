import { HEADLESS_ENV, parseBooleanEnv } from '../shared/browser';

const LOG_PREFIX = 'registry-service';
const DEFAULT_PORT = 3001;
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_MAX_ATTEMPTS = 3;
// Database 1 of the Redis the USCIS scraper already uses (it lives in database 0): same container, no shared keys.
const DEFAULT_REDIS_ADDRESS = 'localhost:6379/1';
const REDIS_SCHEME = 'redis://';
// One channel for every service that runs on this PC, not one per scraper.
const DEFAULT_SLACK_CHANNEL = '#local-pc-errors';
const DEFAULT_CONNECTION_SLOW_SECONDS = 15;
// Surfshark defaults: rotate through these US cities when the Registry blocks the VPN's exit or the name stops resolving.
const DEFAULT_SURFSHARK_US_CITIES = [
  'New York',
  'Los Angeles',
  'Chicago',
  'Miami',
  'Seattle',
  'Dallas',
  'Atlanta',
  'Denver',
  'Boston',
  'Phoenix',
  'San Francisco',
  'Houston',
];
const DEFAULT_SURFSHARK_WINDOW_TITLE = 'Surfshark';
const DEFAULT_SURFSHARK_CONNECT_TIMEOUT_SECONDS = 30;
const DEFAULT_SURFSHARK_SETTLE_SECONDS = 8;

export interface RedisConnection {
  host: string;
  port: number;
  db: number;
}

export interface SurfsharkConfig {
  /** Whether the service may switch the VPN at all. Surfshark off or not wanted -> false. */
  enabled: boolean;
  /** The US cities to rotate through, in order. */
  cities: string[];
  /** How many cities one lookup may try before giving up (capped at cities.length). */
  maxRotations: number;
  /** The window title the PowerShell script looks for. */
  windowTitle: string;
  /** Optional path to an external .ps1 that replaces the embedded script (for local tuning). */
  scriptPath?: string;
  /** How long the PowerShell script may take before the switch is aborted. */
  connectTimeoutMilliseconds: number;
  /** How long to wait for the new tunnel to come up (DNS of the Registry resolves again). */
  settleMilliseconds: number;
}

export interface ServiceConfig {
  port: number;
  apiKey: string;
  webhookApiKey: string;
  redis: RedisConnection;
  concurrency: number;
  maxAttempts: number;
  awsProfile: string;
  awsRegion: string;
  headless: boolean;
  environment: string;
  sentryDsn?: string;
  slackChannel: string;
  isSlackTokenSet: boolean;
  connectionSlowMilliseconds: number;
  surfshark: SurfsharkConfig;
}

export function getServiceConfig(env: NodeJS.ProcessEnv): ServiceConfig {
  const apiKey = env.API_KEY?.trim();
  if (!apiKey) {
    throw new Error('API_KEY is required.');
  }
  const webhookApiKey = env.WEBHOOK_API_KEY?.trim();
  if (!webhookApiKey) {
    throw new Error('WEBHOOK_API_KEY is required.');
  }

  return {
    port: getPositiveInteger(env.PORT, DEFAULT_PORT, 'PORT'),
    apiKey,
    webhookApiKey,
    redis: getRedisConnection(env.CLIENT_LOCAL_REDIS?.trim() || DEFAULT_REDIS_ADDRESS),
    concurrency: getPositiveInteger(env.REGISTRY_CONCURRENCY, DEFAULT_CONCURRENCY, 'REGISTRY_CONCURRENCY'),
    maxAttempts: getPositiveInteger(env.REGISTRY_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, 'REGISTRY_MAX_ATTEMPTS'),
    awsProfile: env.AWS_PROFILE?.trim() || 'default',
    awsRegion: env.AWS_REGION?.trim() || 'us-east-1',
    headless: parseBooleanEnv(env[HEADLESS_ENV], true, LOG_PREFIX),
    environment: env.NODE_ENV?.trim() || 'production',
    sentryDsn: env.SENTRY_DSN?.trim() || undefined,
    slackChannel: env.SLACK_CHANNEL?.trim() || DEFAULT_SLACK_CHANNEL,
    isSlackTokenSet: Boolean(env.SLACK_TOKEN?.trim()),
    connectionSlowMilliseconds: getPositiveInteger(env.CONNECTION_SLOW_SECONDS, DEFAULT_CONNECTION_SLOW_SECONDS, 'CONNECTION_SLOW_SECONDS') * 1000,
    surfshark: getSurfsharkConfig(env),
  };
}

// Same variable and `host:port` format as the USCIS scraper, plus an optional `/database`; a full redis:// URL is accepted too.
function getRedisConnection(redisAddress: string): RedisConnection {
  const url = new URL(redisAddress.includes('://') ? redisAddress : `${REDIS_SCHEME}${redisAddress}`);
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    db: Number(url.pathname.replace('/', '') || 0),
  };
}

function getPositiveInteger(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a whole number greater than 0.`);
  }
  return value;
}

export function getSurfsharkConfig(env: NodeJS.ProcessEnv): SurfsharkConfig {
  const cities = getCsvList(env.SURFSHARK_US_CITIES, DEFAULT_SURFSHARK_US_CITIES);
  const maxRotations = getPositiveInteger(env.SURFSHARK_MAX_ROTATIONS, cities.length, 'SURFSHARK_MAX_ROTATIONS');
  return {
    enabled: parseBooleanEnv(env.SURFSHARK_ENABLED, true, LOG_PREFIX),
    cities,
    maxRotations: Math.min(maxRotations, cities.length),
    windowTitle: env.SURFSHARK_WINDOW_TITLE?.trim() || DEFAULT_SURFSHARK_WINDOW_TITLE,
    scriptPath: env.SURFSHARK_PS_PATH?.trim() || undefined,
    connectTimeoutMilliseconds: getPositiveInteger(env.SURFSHARK_CONNECT_TIMEOUT_SECONDS, DEFAULT_SURFSHARK_CONNECT_TIMEOUT_SECONDS, 'SURFSHARK_CONNECT_TIMEOUT_SECONDS') * 1000,
    settleMilliseconds: getPositiveInteger(env.SURFSHARK_SETTLE_SECONDS, DEFAULT_SURFSHARK_SETTLE_SECONDS, 'SURFSHARK_SETTLE_SECONDS') * 1000,
  };
}

// A comma-separated list ("New York, Miami, Seattle") or the default when blank/unset.
function getCsvList(raw: string | undefined, fallback: string[]): string[] {
  if (!raw || !raw.trim()) {
    return fallback;
  }
  const list = raw.split(',').map((item) => item.trim()).filter(Boolean);
  return list.length ? list : fallback;
}
