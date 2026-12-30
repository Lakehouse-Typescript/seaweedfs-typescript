import { openRangeFile, type RangeFile } from './range-file.js';
import { integer, parseFileId } from '../protocol.js';
import { bytes, Http, json, malformed, SeaweedFSError, validateBody } from './http.js';
import { MasterClient } from './master.js';
import type {
  Assignment,
  ClientOptions,
  FileStat,
  Placement,
  ReadOptions,
  RequestOptions,
  UploadBody,
  UploadResult,
  VolumeLocation,
  VolumeStatus,
  VolumeWriteOptions,
} from './types.js';

function authorized<T extends RequestOptions>(options: T, authorization?: string): T {
  if (!authorization) {
    return options;
  }
  const headers = new Headers(options.headers);
  headers.set('Authorization', authorization);
  return { ...options, headers };
}

export class VolumeClient {
  private readonly master: MasterClient;
  private readonly options: ClientOptions;

  constructor(options: ClientOptions = {}) {
    this.options = { ...options };
    this.master = new MasterClient(options);
  }

  private http(location: VolumeLocation): Http {
    const host = (this.options.preferPublicUrl && location.publicUrl) || location.url;
    const scheme = this.options.masterUrl ? new URL(this.options.masterUrl).protocol : 'http:';
    const url =
      this.options.volumeUrl?.(location) ?? (/^https?:\/\//i.test(host) ? host : scheme + '//' + host);
    return new Http(url, this.options, true);
  }

  async health(location: VolumeLocation, options: RequestOptions = {}): Promise<void> {
    return this.http(location).empty('HEAD', '/healthz', options);
  }

  async status(location: VolumeLocation, options: RequestOptions = {}): Promise<VolumeStatus> {
    const response = await this.http(location).request('GET', '/status', options);
    const data = await json(response);
    if (typeof data.Version !== 'string' || !(data.Volumes === null || Array.isArray(data.Volumes))) {
      throw malformed(response, 'Invalid volume status');
    }
    return data as VolumeStatus;
  }

  async upload(
    body: UploadBody,
    options: Placement & VolumeWriteOptions = {},
  ): Promise<UploadResult & { fid: string }> {
    validateBody(body);
    const assignment = await this.master.assign({ ...options, headers: undefined, count: 1 });
    const result = await this.write(assignment, body, options);
    return { ...result, fid: assignment.fid };
  }

  /** Pass an assignment to use its selected volume directly, or a file ID to rediscover it. */
  async write(
    target: Assignment | string,
    body: UploadBody,
    options: VolumeWriteOptions = {},
  ): Promise<UploadResult> {
    const fid = typeof target === 'string' ? target : target.fid;
    parseFileId(fid);
    if (options.ts !== undefined) {
      integer(options.ts, 'ts');
    }
    const info =
      typeof target === 'string' ? await this.master.lookup(fid, { signal: options.signal }) : target;
    const location = 'locations' in info ? info.locations[0]! : info;
    return this.http(location).upload(
      '/' + fid,
      body,
      authorized(options, info.authorization),
      { ts: options.ts },
      options.filename,
    );
  }

  private async fromReplica<T, O extends RequestOptions>(
    fid: string,
    options: O,
    read: (http: Http, opts: O) => Promise<T>,
  ): Promise<T> {
    const info = await this.master.lookup(fid, { read: true, signal: options.signal });
    for (const [index, location] of info.locations.entries()) {
      const http = this.http(location);
      try {
        return await read(http, authorized(options, info.authorization));
      } catch (error) {
        const transient =
          error instanceof TypeError ||
          (error instanceof DOMException && error.name === 'TimeoutError') ||
          (error instanceof SeaweedFSError && (error.notFound || error.status >= 500));
        if (!transient || options.signal?.aborted || index === info.locations.length - 1) {
          throw error;
        }
      }
    }
    throw new Error('No available replicas');
  }

  async get(fid: string, options: ReadOptions = {}): Promise<Response> {
    parseFileId(fid);
    return this.fromReplica(fid, options, (http, opts) => http.get('/' + fid, opts));
  }

  openRangeFile(fid: string, options: RequestOptions = {}): Promise<RangeFile> {
    return openRangeFile(this, fid, options);
  }

  async read(fid: string, options: ReadOptions = {}): Promise<Buffer> {
    return bytes(await this.get(fid, options));
  }

  async stat(fid: string, options: RequestOptions = {}): Promise<FileStat> {
    parseFileId(fid);
    return this.fromReplica(fid, options, (http, opts) => http.stat('/' + fid, opts));
  }

  async delete(fid: string, options: RequestOptions = {}): Promise<void> {
    parseFileId(fid);
    const info = await this.master.lookup(fid, { signal: options.signal });
    return this.http(info.locations[0]!).empty('DELETE', '/' + fid, authorized(options, info.authorization));
  }
}
