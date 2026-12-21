import { promises as dns } from 'dns';
import * as os from 'os';
import { setTimeout as pause } from 'timers/promises';
import { REGISTRY_URL } from '../registry/cli';
import { ServiceConfig } from './config';
import { REACHABILITY_URL, REGISTRY_HOST } from './connectionWatchdog';
import { getNewYorkClock } from './newYorkTime';
import type { SurfsharkController } from './surfshark';

// Answers on a bare IP address: the PC's public address is read even with name resolution down.
const PUBLIC_ADDRESS_BY_IP_URL = 'https://1.1.1.1/cdn-cgi/trace';
const PUBLIC_ADDRESS_DETAIL_URL = 'https://ipinfo.io/json';
// Asked directly, past the VPN's own name servers: they tell a dead name server from a name nobody resolves.
const PUBLIC_NAME_SERVERS = ['1.1.1.1', '8.8.8.8'];
const CONTROL_HOST = new URL(REACHABILITY_URL).hostname;
const PC_NAME_SERVERS = "the PC's name servers";
const OPERATING_SYSTEM_RESOLVER = 'the operating system (its cache included)';
const PROBE_TIMEOUT_MILLISECONDS = 5_000;
const NO_ANSWER = `no answer in ${PROBE_TIMEOUT_MILLISECONDS / 1000} s`;
// A session cookie of the Registry has no place in a log.
const HEADERS_LEFT_OUT = ['set-cookie'];

interface ProbeFailure extends Error {
  code?: string;
  cause?: NodeJS.ErrnoException;
}

interface CloudflareTrace {
  ip?: string;
  loc?: string;
  colo?: string;
}

interface IpInfoAnswer {
  ip?: string;
  city?: string;
  region?: string;
  country?: string;
  org?: string;
}

export interface NameResolutionProbe {
  host: string;
  through: string;
  addresses?: string[];
  error?: string;
  milliseconds: number;
}

export interface HttpProbe {
  url: string;
  status?: number;
  headers?: Record<string, string>;
  error?: string;
  milliseconds: number;
}

export interface PublicAddress {
  ip?: string;
  city?: string;
  region?: string;
  country?: string;
  organization?: string;
  cloudflareDatacenter?: string;
  problems: string[];
}

export interface NetworkAddress {
  adapter: string;
  family: string;
  address: string;
}

export interface VpnState {
  enabled: boolean;
  lastRequestedCity?: string;
}

export interface MachineState {
  hostname: string;
  operatingSystem: string;
  node: string;
  processId: number;
  serviceUptimeMinutes: number;
  environment: string;
}

export interface ConnectionSnapshot {
  takenAt: string;
  newYorkDay: string;
  newYorkTime: string;
  pcTime: string;
  pcTimeZone: string;
  vpn: VpnState;
  publicAddress: PublicAddress;
  nameServers: string[];
  nameResolution: NameResolutionProbe[];
  networkAddresses: NetworkAddress[];
  machine: MachineState;
  internetRequest: HttpProbe;
  registryRequest: HttpProbe;
}

/** Reads how the PC's way out to the internet looks right now. Every probe has its own deadline and none of them throws. */
export class ConnectionDiagnostics {
  constructor(private readonly config: ServiceConfig, private readonly surfshark: SurfsharkController) {}

  public async getSnapshot(): Promise<ConnectionSnapshot> {
    const takenAt = new Date();
    const newYorkClock = getNewYorkClock(takenAt);
    // Read before the probes: another lookup may move the VPN while they run.
    const vpn: VpnState = { enabled: this.surfshark.isEnabled(), lastRequestedCity: this.surfshark.getLastRequestedCity() };
    const [nameResolution, publicAddress, internetRequest, registryRequest] = await Promise.all([
      this.getNameResolutionProbes(),
      this.getPublicAddress(),
      this.getHttpProbe(REACHABILITY_URL),
      this.getHttpProbe(REGISTRY_URL),
    ]);
    return {
      takenAt: takenAt.toISOString(),
      newYorkDay: newYorkClock.day,
      newYorkTime: newYorkClock.time,
      pcTime: takenAt.toString(),
      pcTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      vpn,
      publicAddress,
      nameServers: dns.getServers(),
      nameResolution,
      networkAddresses: this.getNetworkAddresses(),
      machine: this.getMachineState(),
      internetRequest,
      registryRequest,
    };
  }

  private getNameResolutionProbes(): Promise<NameResolutionProbe[]> {
    return Promise.all([
      this.getNameServerProbe(REGISTRY_HOST),
      this.getOperatingSystemProbe(REGISTRY_HOST),
      ...PUBLIC_NAME_SERVERS.map((nameServer) => this.getNameServerProbe(REGISTRY_HOST, nameServer)),
      this.getNameServerProbe(CONTROL_HOST),
    ]);
  }

  private async getNameServerProbe(host: string, nameServer?: string): Promise<NameResolutionProbe> {
    const through = nameServer ?? PC_NAME_SERVERS;
    const startedAt = Date.now();
    try {
      const resolver = new dns.Resolver({ timeout: PROBE_TIMEOUT_MILLISECONDS, tries: 1 });
      if (nameServer) {
        resolver.setServers([nameServer]);
      }
      const addresses = await resolver.resolve4(host);
      return { host, through, addresses, milliseconds: Date.now() - startedAt };
    } catch (error) {
      return { host, through, error: this.getFailureText(error as ProbeFailure), milliseconds: Date.now() - startedAt };
    }
  }

  private async getOperatingSystemProbe(host: string): Promise<NameResolutionProbe> {
    const through = OPERATING_SYSTEM_RESOLVER;
    const startedAt = Date.now();
    try {
      // The system's resolver takes no deadline of its own.
      const entries = await Promise.race([dns.lookup(host, { all: true }), pause(PROBE_TIMEOUT_MILLISECONDS, undefined)]);
      if (!entries) {
        return { host, through, error: NO_ANSWER, milliseconds: Date.now() - startedAt };
      }
      return { host, through, addresses: entries.map((entry) => entry.address), milliseconds: Date.now() - startedAt };
    } catch (error) {
      return { host, through, error: this.getFailureText(error as ProbeFailure), milliseconds: Date.now() - startedAt };
    }
  }

  private async getPublicAddress(): Promise<PublicAddress> {
    const [trace, detail] = await Promise.all([this.getCloudflareTrace(), this.getIpInfoAnswer()]);
    const problems = [trace, detail].filter((answer): answer is string => typeof answer === 'string');
    const cloudflare: CloudflareTrace = typeof trace === 'string' ? {} : trace;
    const ipInfo: IpInfoAnswer = typeof detail === 'string' ? {} : detail;
    return {
      ip: ipInfo.ip ?? cloudflare.ip,
      city: ipInfo.city,
      region: ipInfo.region,
      country: ipInfo.country ?? cloudflare.loc,
      organization: ipInfo.org,
      cloudflareDatacenter: cloudflare.colo,
      problems,
    };
  }

  private async getCloudflareTrace(): Promise<CloudflareTrace | string> {
    try {
      const trace: Record<string, string> = {};
      for (const line of (await this.getResponseText(PUBLIC_ADDRESS_BY_IP_URL)).split('\n')) {
        const separatorIndex = line.indexOf('=');
        if (separatorIndex > 0) {
          trace[line.slice(0, separatorIndex)] = line.slice(separatorIndex + 1).trim();
        }
      }
      return trace;
    } catch (error) {
      return `${PUBLIC_ADDRESS_BY_IP_URL}: ${this.getFailureText(error as ProbeFailure)}`;
    }
  }

  private async getIpInfoAnswer(): Promise<IpInfoAnswer | string> {
    try {
      return JSON.parse(await this.getResponseText(PUBLIC_ADDRESS_DETAIL_URL)) as IpInfoAnswer;
    } catch (error) {
      return `${PUBLIC_ADDRESS_DETAIL_URL}: ${this.getFailureText(error as ProbeFailure)}`;
    }
  }

  private async getResponseText(url: string): Promise<string> {
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), PROBE_TIMEOUT_MILLISECONDS);
    try {
      const response = await fetch(url, { signal: abortController.signal });
      return await response.text();
    } catch (error) {
      throw abortController.signal.aborted ? new Error(NO_ANSWER) : error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async getHttpProbe(url: string): Promise<HttpProbe> {
    const startedAt = Date.now();
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), PROBE_TIMEOUT_MILLISECONDS);
    try {
      const response = await fetch(url, { signal: abortController.signal, redirect: 'manual' });
      const headers = this.getHeaders(response.headers);
      await response.body?.cancel();
      return { url, status: response.status, headers, milliseconds: Date.now() - startedAt };
    } catch (error) {
      const failureText = abortController.signal.aborted ? NO_ANSWER : this.getFailureText(error as ProbeFailure);
      return { url, error: failureText, milliseconds: Date.now() - startedAt };
    } finally {
      clearTimeout(timeout);
    }
  }

  private getHeaders(responseHeaders: Headers): Record<string, string> {
    const headers: Record<string, string> = {};
    responseHeaders.forEach((value, name) => {
      if (!HEADERS_LEFT_OUT.includes(name.toLowerCase())) {
        headers[name] = value;
      }
    });
    return headers;
  }

  private getNetworkAddresses(): NetworkAddress[] {
    const networkAddresses: NetworkAddress[] = [];
    for (const [adapter, entries] of Object.entries(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (!entry.internal) {
          networkAddresses.push({ adapter, family: String(entry.family), address: entry.address });
        }
      }
    }
    return networkAddresses;
  }

  private getMachineState(): MachineState {
    return {
      hostname: os.hostname(),
      operatingSystem: `${os.platform()} ${os.release()}`,
      node: process.version,
      processId: process.pid,
      serviceUptimeMinutes: Math.round(process.uptime() / 60),
      environment: this.config.environment,
    };
  }

  // fetch keeps the system's error code one level down, in the failure's cause.
  private getFailureText(failure: ProbeFailure): string {
    const code = failure.code ?? failure.cause?.code;
    const detail = failure.cause?.message ?? failure.message;
    return code ? `${code}: ${detail}` : detail;
  }
}
