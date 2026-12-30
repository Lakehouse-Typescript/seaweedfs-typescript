import { integer, tagName, ttlSeconds } from '../protocol.js';
import type {
  ClientOptions,
  FileStat,
  Placement,
  ReadOptions,
  RequestOptions,
  UploadBody,
  UploadOptions,
  UploadResult,
} from './types.js';

export class SeaweedFSError extends Error {
  override readonly name = 'SeaweedFSError';
  constructor(
    message: string,
    readonly status: number,
    readonly method: string,
    readonly url: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  get notFound(): boolean {
    return this.status === 404;
  }
}

type Params = Record<string, string | number | boolean | undefined>;

export function endpoint(address: string | URL): string {
  const url = new URL(address);
  if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash || url.username || url.password) {
    throw new TypeError('Expected an HTTP(S) endpoint with an optional path prefix');
  }
  return url.href.replace(/\/+$/, '');
}

export function placement(options: Placement): Params {
  const { collection, dataCenter, rack, dataNode, replication, disk, ttl } = options;
  if (ttl) {
    ttlSeconds(ttl);
  }
  if (replication && !/^\d{3}$/.test(replication)) {
    throw new TypeError('Replication must contain three digits');
  }
  return { collection, dataCenter, rack, dataNode, replication, disk, ttl };
}

export function tagHeaders(tags: Record<string, string> = {}): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(tags)) {
    headers.set(tagName(name), value);
  }
  return headers;
}

function readHeaders(options: ReadOptions): Headers {
  const headers = new Headers({ 'Accept-Encoding': 'identity' });
  const { range, ifMatch, ifNoneMatch, ifModifiedSince } = options;
  if (ifMatch) {
    headers.set('If-Match', ifMatch);
  }
  if (ifNoneMatch) {
    headers.set('If-None-Match', ifNoneMatch);
  }
  if (ifModifiedSince) {
    headers.set('If-Modified-Since', ifModifiedSince.toUTCString());
  }
  if (range) {
    if ('suffix' in range) {
      headers.set('Range', 'bytes=-' + integer(range.suffix, 'suffix', 1));
    } else {
      const start = integer(range.start, 'start');
      const end = range.end === undefined ? '' : integer(range.end, 'end', start);
      headers.set('Range', 'bytes=' + start + '-' + end);
    }
  }
  return headers;
}

function verifyRange(response: Response, range: NonNullable<ReadOptions['range']>): boolean {
  const parts = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  if (response.status !== 206 || !parts) {
    return false;
  }
  const total = Number(parts[3]);
  if (!Number.isSafeInteger(total) || total < 1) {
    return false;
  }
  const start = 'suffix' in range ? Math.max(0, total - range.suffix) : range.start;
  const end = 'suffix' in range ? total - 1 : Math.min(range.end ?? total - 1, total - 1);
  const length = response.headers.get('content-length');
  return (
    start <= end &&
    Number(parts[1]) === start &&
    Number(parts[2]) === end &&
    (length === null || Number(length) === end - start + 1)
  );
}

function merge(...groups: (RequestInit['headers'] | undefined)[]): Headers {
  const result = new Headers();
  for (const group of groups) {
    if (group) {
      new Headers(group).forEach((value, key) => result.set(key, value));
    }
  }
  return result;
}

async function failure(response: Response, method: string, url: URL): Promise<SeaweedFSError> {
  let detail = '';
  const reader = response.body?.getReader();
  if (reader) {
    try {
      const decoder = new TextDecoder();
      while (detail.length < 4096) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        detail += decoder.decode(value.subarray(0, 4096), { stream: true });
      }
      detail = detail.slice(0, 4096).trim();
      if (detail.startsWith('{')) {
        const parsed = JSON.parse(detail);
        detail = parsed.error ?? parsed.message ?? detail;
      }
    } catch {
      // Keep the HTTP status even when the error body is incomplete.
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  return new SeaweedFSError(
    method + ' ' + url.pathname + ' (' + response.status + ') ' + (detail || response.statusText),
    response.status,
    method,
    url.href,
  );
}

export function malformed(response: Response, message: string, method = 'GET'): SeaweedFSError {
  return new SeaweedFSError(message, response.status, method, response.url);
}

export async function json(response: Response, method = 'GET'): Promise<Record<string, unknown>> {
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text, (_key, value, context?: { source?: string }) => {
      if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
        return context?.source ?? String(value);
      }
      return value;
    });
  } catch (cause) {
    throw new SeaweedFSError('Expected JSON from SeaweedFS', response.status, method, response.url, {
      cause,
    });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.error) {
    throw malformed(response, data?.error || 'Unexpected SeaweedFS response', method);
  }
  return data;
}

// Some volume servers consume URL-encoded PUT bodies while parsing form parameters.
// A single streamed file part keeps those bytes separate from the URL parameters.
export async function* formFile(body: UploadBody, filename: string, mime: string, boundary: string) {
  const disposition =
    'Content-Disposition: form-data; name="file"; filename="' + filename.replaceAll('"', '\\"') + '"';
  yield Buffer.from('--' + boundary + '\r\n' + disposition + '\r\nContent-Type: ' + mime + '\r\n\r\n');
  if (typeof body === 'string' || body instanceof Uint8Array) {
    yield Buffer.from(body);
  } else if (body instanceof ArrayBuffer) {
    yield new Uint8Array(body);
  } else {
    const stream = body instanceof Blob ? body.stream() : body;
    for await (const chunk of stream) {
      yield chunk;
    }
  }
  yield Buffer.from('\r\n--' + boundary + '--\r\n');
}

export function validateBody(body: UploadBody): void {
  if (
    typeof body === 'string' ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof Blob ||
    body instanceof ReadableStream
  ) {
    return;
  }
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('Expected a string, byte buffer, Blob or byte stream');
  }
}

function bodyLength(body: UploadBody): number | undefined {
  if (typeof body === 'string') {
    return Buffer.byteLength(body);
  }
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    return body.byteLength;
  }
  if (body instanceof Blob) {
    return body.size;
  }
  return undefined;
}

function receipt(
  result: Record<string, unknown>,
  response: Response,
  method: string,
  expected?: number,
): UploadResult {
  const { size = 0, name, mime, eTag, contentMd5 } = result;
  if (!Number.isSafeInteger(size) || Number(size) < 0 || (expected !== undefined && size !== expected)) {
    throw malformed(response, 'Invalid upload size', method);
  }
  if (result.size === undefined && name === undefined && eTag === undefined) {
    throw malformed(response, 'Expected an upload receipt', method);
  }
  for (const field of [name, mime, eTag, contentMd5]) {
    if (field !== undefined && typeof field !== 'string') {
      throw malformed(response, 'Invalid upload receipt', method);
    }
  }
  return {
    size: Number(size),
    name: name as string | undefined,
    mime: mime as string | undefined,
    eTag: (eTag as string | undefined) ?? response.headers.get('etag')?.replace(/^"|"$/g, ''),
    contentMd5: (contentMd5 as string | undefined) || response.headers.get('content-md5') || undefined,
  };
}

export class Http {
  readonly base: string;
  private readonly headers: Headers;
  private readonly send: typeof fetch;
  private readonly timeout?: number;

  constructor(
    url: string | URL,
    options: ClientOptions,
    private readonly volume = false,
  ) {
    this.base = endpoint(url);
    this.headers = new Headers(volume ? options.volumeHeaders : options.headers);
    this.send = options.fetch ?? globalThis.fetch;
    if (options.timeoutMs !== undefined) {
      this.timeout = integer(options.timeoutMs, 'timeoutMs', 1, 0x7fffffff);
    }
  }

  async request(
    method: string,
    path: string,
    options: RequestOptions,
    query: Params = {},
    headers?: RequestInit['headers'],
    body?: UploadBody,
  ): Promise<Response> {
    const url = new URL(this.base + path);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) {
        url.searchParams.set(name, String(value));
      }
    }
    let { signal } = options;
    if (this.timeout) {
      const timeout = AbortSignal.timeout(this.timeout);
      signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    }
    const init: RequestInit & { duplex?: 'half' } = {
      method,
      signal,
      headers: merge(this.headers, options.headers, headers),
    };
    if (body !== undefined) {
      init.body = body as BodyInit;
      init.duplex = 'half';
    }
    const response = await this.send(url, init);
    if (!response.ok && !(response.status === 304 && (method === 'GET' || method === 'HEAD'))) {
      throw await failure(response, method, url);
    }
    return response;
  }

  async empty(
    method: string,
    path: string,
    options: RequestOptions,
    query?: Params,
    headers?: RequestInit['headers'],
  ): Promise<void> {
    const response = await this.request(method, path, options, query, headers);
    await response.body?.cancel();
  }

  async get(path: string, options: ReadOptions): Promise<Response> {
    const response = await this.request('GET', path, options, {}, readHeaders(options));
    if (options.range && response.status !== 304 && !verifyRange(response, options.range)) {
      await response.body?.cancel();
      throw malformed(response, 'Server did not return the requested byte range');
    }
    return response;
  }

  async stat(path: string, options: RequestOptions): Promise<FileStat> {
    const { headers } = await this.request('HEAD', path, options, {}, { 'Accept-Encoding': 'identity' });
    const tags = Object.create(null) as Record<string, string>;
    headers.forEach((value, name) => {
      if (name.startsWith('seaweed-')) {
        tags[name.slice(8)] = value;
      }
    });
    const size = headers.get('content-length');
    const modified = headers.get('last-modified');
    return {
      size: size === null ? undefined : Number(size),
      contentType: headers.get('content-type') ?? undefined,
      eTag: headers.get('etag') ?? undefined,
      lastModified: modified ? new Date(modified) : undefined,
      tags,
      headers,
    };
  }

  async upload(
    path: string,
    body: UploadBody,
    options: UploadOptions,
    query: Params,
    filename?: string,
  ): Promise<UploadResult> {
    validateBody(body);
    const expected = query.op || query.offset ? undefined : bodyLength(body);
    const headers = tagHeaders(options.tags);
    const mime = options.contentType?.trim() || (body instanceof Blob ? body.type : undefined);
    headers.set('Content-Type', mime || 'application/octet-stream');
    if (options.contentMd5) {
      headers.set('Content-MD5', options.contentMd5);
    }
    if (filename) {
      if (/[\r\n\\/]/.test(filename)) {
        throw new TypeError('Expected a file name');
      }
      headers.set(
        'Content-Disposition',
        "attachment; name=file; filename*=UTF-8''" + encodeURIComponent(filename).replaceAll("'", '%27'),
      );
    }
    let method = 'PUT';
    if (this.volume && mime && /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(mime)) {
      const boundary = 'seaweedfs-' + crypto.randomUUID();
      headers.set('Content-Type', 'multipart/form-data; boundary=' + boundary);
      headers.delete('Content-Disposition');
      body = formFile(body, filename ?? path.slice(1), mime, boundary);
      method = 'POST';
    }
    const response = await this.request(
      method,
      path,
      options,
      { ...query, fsync: options.fsync },
      headers,
      body,
    );
    const eTag = response.headers.get('etag')?.replace(/^"|"$/g, '');
    if (response.status === 204) {
      return { unchanged: true, eTag };
    }
    return receipt(await json(response, method), response, method, expected);
  }
}

export async function bytes(response: Response): Promise<Buffer> {
  if (response.status === 304) {
    throw malformed(response, 'Not modified. Use get() to handle a conditional response.');
  }
  const result = Buffer.from(await response.arrayBuffer());
  const range = /^bytes (\d+)-(\d+)\//.exec(response.headers.get('content-range') ?? '');
  if (response.status === 206 && range && result.length !== Number(range[2]) - Number(range[1]) + 1) {
    throw malformed(response, 'Incomplete range read');
  }
  return result;
}
