export interface ClientOptions {
  filerUrl?: string | URL;
  masterUrl?: string | URL;
  /** Headers for the configured master and filer endpoints. */
  headers?: RequestInit['headers'];
  /** Explicit headers for volume requests. Master-issued authorization takes precedence. */
  volumeHeaders?: RequestInit['headers'];
  preferPublicUrl?: boolean;
  /** Override discovery, for example to reach nodes through a proxy. */
  volumeUrl?: (location: VolumeLocation) => string | URL;
  fetch?: typeof globalThis.fetch;
  /** Per HTTP request, including reading the response body. */
  timeoutMs?: number;
}

export interface RequestOptions {
  signal?: AbortSignal;
  headers?: RequestInit['headers'];
}

export type UploadBody =
  string | Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>;
export type ByteRange = { start: number; end?: number } | { suffix: number };

export interface ReadOptions extends RequestOptions {
  /** Inclusive HTTP byte offsets, or the last N bytes. */
  range?: ByteRange;
  ifMatch?: string;
  ifNoneMatch?: string;
  ifModifiedSince?: Date;
}

export interface Placement {
  collection?: string;
  dataCenter?: string;
  rack?: string;
  dataNode?: string;
  replication?: string;
  disk?: string;
  ttl?: string;
}

export interface UploadOptions extends RequestOptions {
  contentType?: string;
  contentMd5?: string;
  tags?: Record<string, string>;
  fsync?: boolean;
}

export interface WriteOptions extends UploadOptions, Placement {
  mode?: number;
  maxMB?: number;
  saveInside?: boolean;
  offset?: number;
  append?: boolean;
}

export interface VolumeWriteOptions extends UploadOptions {
  filename?: string;
  /** Modification time in Unix seconds. */
  ts?: number;
}

export interface UploadResult {
  name?: string;
  /** Total file size reported by the server. An unchanged volume write may omit this. */
  size?: number;
  eTag?: string;
  mime?: string;
  contentMd5?: string;
  unchanged?: boolean;
}

export interface FileStat {
  size?: number;
  contentType?: string;
  eTag?: string;
  lastModified?: Date;
  tags: Record<string, string>;
  headers: Headers;
}

export interface FileChunk {
  file_id: string;
  size?: number;
  offset?: number;
  e_tag?: string;
  modified_ts_ns?: number | string;
  [field: string]: unknown;
}

export interface FilerEntry {
  path: string;
  name: string;
  isDirectory: boolean;
  mode: number;
  size: number;
  mime: string;
  modified: string;
  created: string;
  ttlSeconds: number;
  chunks: FileChunk[];
  /** Original JSON fields. Integers beyond JS safe precision are returned as decimal strings. */
  raw: Record<string, unknown>;
}

export interface ListOptions extends RequestOptions {
  limit?: number;
  lastFileName?: string;
  namePattern?: string;
  namePatternExclude?: string;
}

export interface DirectoryPage {
  path: string;
  entries: FilerEntry[];
  limit: number;
  lastFileName: string;
  hasMore: boolean;
}

export interface VolumeLocation {
  url: string;
  publicUrl?: string;
  dataCenter?: string;
  grpcPort?: number;
}

export interface Assignment extends VolumeLocation {
  fid: string;
  count: number;
  /** Scoped authorization returned by the master, if configured. */
  authorization?: string;
}

export interface LookupResult {
  locations: VolumeLocation[];
  authorization?: string;
}

export interface ClusterStatus {
  IsLeader: boolean;
  Leader: string;
  Peers?: string[];
}

export interface SubmitResult {
  fid: string;
  fileName: string;
  fileUrl: string;
  size: number;
  eTag?: string;
}

export interface VolumeStatus {
  Version: string;
  Volumes: Array<{
    Id: number;
    Collection: string;
    FileCount: number;
    Size: number;
    ReadOnly?: boolean;
    [field: string]: unknown;
  }> | null;
  [field: string]: unknown;
}

export interface ClusterTopology {
  Version?: string;
  Topology: {
    DataCenters: Array<{
      Id: string;
      Racks: Array<{
        Id: string;
        DataNodes: Array<{ Url: string; PublicUrl?: string; Volumes: number; VolumeIds?: string }> | null;
      }> | null;
    }> | null;
    Layouts?: Array<{ replication: string; collection: string; writables: number[] | null }> | null;
    [field: string]: unknown;
  };
  [field: string]: unknown;
}
