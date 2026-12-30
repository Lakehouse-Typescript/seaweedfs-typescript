import { integer, parseFileId } from '../protocol.js';
import { Http, validateBody, formFile, json, malformed, placement } from './http.js';
import type {
  Assignment,
  ClientOptions,
  ClusterStatus,
  ClusterTopology,
  SubmitResult,
  UploadBody,
  LookupResult,
  Placement,
  RequestOptions,
  VolumeLocation,
} from './types.js';

function location(value: unknown, response: Response): VolumeLocation {
  const item = value as VolumeLocation;
  if (
    !item ||
    typeof item.url !== 'string' ||
    !item.url ||
    (item.publicUrl !== undefined && typeof item.publicUrl !== 'string')
  ) {
    throw malformed(response, 'Missing volume location');
  }
  return { url: item.url, publicUrl: item.publicUrl, dataCenter: item.dataCenter, grpcPort: item.grpcPort };
}

export class MasterClient {
  private readonly http: Http;

  constructor(options: ClientOptions = {}) {
    this.http = new Http(options.masterUrl ?? 'http://127.0.0.1:9333', options);
  }

  async assign(
    options: Placement & RequestOptions & { count?: number; writableVolumeCount?: number } = {},
  ): Promise<Assignment> {
    const { count, writableVolumeCount } = options;
    if (count !== undefined) {
      integer(count, 'count', 1, 0xffffffff);
    }
    if (writableVolumeCount !== undefined) {
      integer(writableVolumeCount, 'writableVolumeCount', 1);
    }
    const response = await this.http.request('GET', '/dir/assign', options, {
      ...placement(options),
      count,
      writableVolumeCount,
    });
    const data = await json(response);
    if (typeof data.fid !== 'string') {
      throw malformed(response, 'Missing file ID');
    }
    parseFileId(data.fid);
    return {
      ...location(data, response),
      fid: data.fid,
      count: integer(Number(data.count ?? 1), 'count', 1),
      authorization: response.headers.get('authorization') ?? undefined,
    };
  }

  /** Use a file ID for scoped authorization, or a numeric volume ID for discovery. */
  async lookup(
    id: number | string,
    options: RequestOptions & { read?: boolean; collection?: string } = {},
  ): Promise<LookupResult> {
    const byFile = typeof id === 'string' && id.includes(',');
    if (byFile) {
      parseFileId(id);
    } else {
      integer(Number(id), 'volumeId', 1, 0xffffffff);
    }
    const query = byFile ? { fileId: id, read: options.read ? 'yes' : undefined } : { volumeId: id };
    const response = await this.http.request('GET', '/dir/lookup', options, {
      ...query,
      collection: options.collection,
    });
    const data = await json(response);
    if (!Array.isArray(data.locations) || !data.locations.length) {
      throw malformed(response, 'Master returned no volume locations');
    }
    return {
      locations: data.locations.map((item) => location(item, response)),
      authorization: response.headers.get('authorization') ?? undefined,
    };
  }

  async status(options: RequestOptions = {}): Promise<ClusterStatus> {
    const response = await this.http.request('GET', '/cluster/status', options);
    const status = await json(response);
    if (typeof status.IsLeader !== 'boolean' || typeof status.Leader !== 'string') {
      throw malformed(response, 'Invalid cluster status');
    }
    return status as unknown as ClusterStatus;
  }

  health(options: RequestOptions = {}): Promise<void> {
    return this.http.empty('HEAD', '/cluster/healthz', options);
  }

  async topology(options: RequestOptions = {}): Promise<ClusterTopology> {
    const response = await this.http.request('GET', '/dir/status', options);
    const result = await json(response);
    const topology = result.Topology as ClusterTopology['Topology'] | undefined;
    if (!topology || !(topology.DataCenters === null || Array.isArray(topology.DataCenters))) {
      throw malformed(response, 'Invalid cluster topology');
    }
    return result as ClusterTopology;
  }

  /** Submit one file through the master. Use volume.upload for direct placement control. */
  async submit(
    body: UploadBody,
    options: RequestOptions & { filename: string; contentType?: string },
  ): Promise<SubmitResult> {
    validateBody(body);
    const { filename } = options;
    if (!filename || /[\r\n\\/]/.test(filename)) {
      throw new TypeError('Expected a file name');
    }
    const type = options.contentType || (body instanceof Blob && body.type) || 'application/octet-stream';
    const mime = new Headers({ 'content-type': type }).get('content-type')!;
    const boundary = 'seaweedfs-' + crypto.randomUUID();
    const response = await this.http.request(
      'POST',
      '/submit',
      options,
      {},
      {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
      },
      formFile(body, filename, mime, boundary),
    );
    const data = await json(response, 'POST');
    if (
      typeof data.fid !== 'string' ||
      typeof data.fileUrl !== 'string' ||
      typeof data.fileName !== 'string'
    ) {
      throw malformed(response, 'Invalid submit response', 'POST');
    }
    parseFileId(data.fid);
    return {
      fid: data.fid,
      fileUrl: data.fileUrl,
      fileName: data.fileName,
      size: integer(Number(data.size ?? 0), 'size'),
      eTag: typeof data.eTag === 'string' ? data.eTag : undefined,
    };
  }
}
