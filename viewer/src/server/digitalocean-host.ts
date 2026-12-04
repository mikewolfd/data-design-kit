import type { SearchHostPort } from './ports';
import { SearchServiceError } from './serenedb-search';

export interface DigitalOceanDropletHostOptions {
  dropletId?: string;
  dropletTag?: string;
  apiToken?: string;
  explicitUrl?: string;
  networkScope?: 'public' | 'private';
  scheme?: 'http' | 'https';
  port?: number;
  stateDir?: string;
  dataMountDir?: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Default SearchHostPort adapter representing a DigitalOcean Droplet running SereneDB (`spicyengine`).
 * Pure Web-Standard `fetch` (zero `node:*` imports) so it runs identically on Cloudflare Workers and Node.
 */
export class DigitalOceanDropletSearchHost implements SearchHostPort {
  readonly provider = 'digitalocean' as const;
  private readonly dropletId: string | undefined;
  private readonly dropletTag: string;
  private readonly apiToken: string | undefined;
  private readonly explicitUrl: string | undefined;
  private readonly networkScope: 'public' | 'private';
  private readonly scheme: 'http' | 'https';
  private readonly port: number;
  private readonly stateDir: string;
  private readonly dataMountDir: string;
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: DigitalOceanDropletHostOptions = {}) {
    this.dropletId = options.dropletId?.trim() || undefined;
    this.dropletTag = options.dropletTag?.trim() || 'ddk-serenedb';
    this.apiToken = options.apiToken?.trim() || undefined;
    this.explicitUrl = options.explicitUrl?.trim().replace(/\/+$/, '') || undefined;
    this.networkScope = options.networkScope === 'private' ? 'private' : 'public';
    this.scheme = options.scheme === 'http' ? 'http' : 'https';
    this.port =
      options.port && options.port > 0 ? options.port : this.scheme === 'https' ? 443 : 8090;
    this.stateDir = options.stateDir ?? '/var/lib/spicyengine/runtime';
    this.dataMountDir = options.dataMountDir ?? '/var/lib/spicyengine/data';
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.digitalocean.com/v2').replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 10_000;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private scrub(text: string): string {
    if (this.apiToken && text.includes(this.apiToken)) {
      return text.split(this.apiToken).join('[REDACTED]');
    }
    return text;
  }

  async describeHost(signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.apiToken) {
      return {
        provider: 'digitalocean',
        configured: false,
        dropletId: this.dropletId ?? null,
        dropletTag: this.dropletTag,
        explicitEndpoint: this.explicitUrl ?? null,
      };
    }

    const path = this.dropletId
      ? `/droplets/${encodeURIComponent(this.dropletId)}`
      : `/droplets?tag_name=${encodeURIComponent(this.dropletTag)}&per_page=20`;
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let resp: Response;
    try {
      resp = await this.fetchFn(`${this.apiBaseUrl}${path}`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${this.apiToken}`,
        },
        redirect: 'manual',
        signal: mergedSignal,
      });
    } catch (err: any) {
      throw new SearchServiceError(
        'do_api_unavailable',
        `DigitalOcean API v2 request failed: ${this.scrub(err?.message ?? String(err))}`,
        503,
      );
    }

    if (resp.status === 404) {
      throw new SearchServiceError(
        'do_droplet_not_found',
        'DigitalOcean Droplet was not found.',
        404,
      );
    }
    if (!resp.ok) {
      throw new SearchServiceError(
        'do_api_error',
        `DigitalOcean API v2 returned HTTP ${resp.status}.`,
        502,
      );
    }

    const payload = (await resp.json()) as any;
    const droplet = this.dropletId
      ? payload?.droplet
      : (payload?.droplets ?? []).find((d: any) => d?.status === 'active') ??
        (payload?.droplets ?? [])[0];
    if (!droplet || typeof droplet !== 'object') {
      throw new SearchServiceError(
        'do_droplet_not_found',
        `No DigitalOcean Droplet matched tag '${this.dropletTag}'.`,
        404,
      );
    }

    const v4: any[] = Array.isArray(droplet.networks?.v4) ? droplet.networks.v4 : [];
    const publicIpv4 = v4.find((n) => n?.type === 'public')?.ip_address ?? null;
    const privateIpv4 = v4.find((n) => n?.type === 'private')?.ip_address ?? null;

    return {
      provider: 'digitalocean',
      configured: true,
      dropletId: String(droplet.id),
      name: droplet.name ?? null,
      status: droplet.status ?? null,
      region: droplet.region?.slug ?? droplet.region ?? null,
      sizeSlug: droplet.size_slug ?? null,
      publicIpv4,
      privateIpv4,
      tags: Array.isArray(droplet.tags) ? droplet.tags : [],
    };
  }

  async resolveEndpoint(signal?: AbortSignal): Promise<string | undefined> {
    if (this.explicitUrl) return this.explicitUrl;
    if (!this.apiToken) return undefined;
    const info = await this.describeHost(signal);
    const ip =
      this.networkScope === 'private'
        ? (info.privateIpv4 as string | null)
        : (info.publicIpv4 as string | null);
    if (!ip) return undefined;
    const defaultPort =
      (this.scheme === 'https' && this.port === 443) ||
      (this.scheme === 'http' && this.port === 80);
    return defaultPort ? `${this.scheme}://${ip}` : `${this.scheme}://${ip}:${this.port}`;
  }

  buildRolloutPlan(options: { lockSha256: string; datasetCount?: number; rebuild?: boolean }) {
    const flag = options.rebuild ? ' --rebuild' : '';
    return {
      provider: 'digitalocean' as const,
      lockSha256: options.lockSha256,
      dropletId: this.dropletId ?? null,
      dropletTag: this.dropletTag,
      stateDir: this.stateDir,
      dataMountDir: this.dataMountDir,
      datasetCount: options.datasetCount ?? 0,
      commands: [
        `spicyengine start --mount ${this.dataMountDir}`,
        `spicyengine publish ${this.stateDir}/dataset.json${flag}`,
        'spicyengine status',
      ],
      readinessProbe: '/v1/catalogs',
      egressModel: 'cloudflare-r2-zero-egress',
    };
  }
}

export class LocalSearchHost implements SearchHostPort {
  readonly provider = 'local' as const;

  constructor(
    private readonly options: {
      host?: string;
      port?: number;
      stateDir?: string;
      explicitUrl?: string;
    } = {},
  ) {}

  async describeHost(): Promise<Record<string, unknown>> {
    return {
      provider: 'local',
      configured: true,
      host: this.options.host ?? '127.0.0.1',
      port: this.options.port ?? 8090,
      stateDir: this.options.stateDir ?? '/tmp/spicyengine-local',
    };
  }

  async resolveEndpoint(): Promise<string | undefined> {
    if (this.options.explicitUrl) return this.options.explicitUrl.replace(/\/+$/, '');
    return `http://${this.options.host ?? '127.0.0.1'}:${this.options.port ?? 8090}`;
  }

  buildRolloutPlan(options: { lockSha256: string; datasetCount?: number; rebuild?: boolean }) {
    const stateDir = this.options.stateDir ?? '/tmp/spicyengine-local';
    const port = this.options.port ?? 8090;
    const flag = options.rebuild ? ' --rebuild' : '';
    return {
      provider: 'local' as const,
      lockSha256: options.lockSha256,
      stateDir,
      datasetCount: options.datasetCount ?? 0,
      commands: [
        `spicyengine start --mount ${stateDir}/data`,
        `spicyengine publish ${stateDir}/dataset.json${flag}`,
        `spicyengine serve --port ${port}`,
      ],
      readinessProbe: '/v1/catalogs',
    };
  }
}
