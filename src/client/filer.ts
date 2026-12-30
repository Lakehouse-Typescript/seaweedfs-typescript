import { openRangeFile, type RangeFile } from './range-file.js';
import {
  pathFromReference,
  rangeSource,
  type FileReference,
  type RangeSource,
  type RangeSourceOptions,
} from './range-source.js';
import {
  baseName,
  encodedPath,
  filePath,
  integer,
  modeText,
  normalizePath,
  parentPath,
  tagName,
} from '../protocol.js';
import { bytes, Http, json, malformed, placement, SeaweedFSError, tagHeaders } from './http.js';
import type {
  ClientOptions,
  DirectoryPage,
  FileChunk,
  FileStat,
  FilerEntry,
  ListOptions,
  ReadOptions,
  RequestOptions,
  UploadBody,
  UploadResult,
  WriteOptions,
} from './types.js';

function entry(value: unknown, response: Response): FilerEntry {
  const item = value as Record<string, unknown>;
  if (!item || typeof item.FullPath !== 'string' || !Number.isInteger(item.Mode)) {
    throw malformed(response, 'Invalid filer entry');
  }
  const path = normalizePath(item.FullPath);
  const chunks = (item.chunks ?? []) as FileChunk[];
  if (!Array.isArray(chunks) || chunks.some((c) => typeof c?.file_id !== 'string')) {
    throw malformed(response, 'Invalid filer chunks');
  }
  const size =
    item.FileSize ?? chunks.reduce((max, chunk) => Math.max(max, (chunk.offset ?? 0) + (chunk.size ?? 0)), 0);
  return {
    path,
    name: baseName(path),
    mode: Number(item.Mode),
    isDirectory: (Number(item.Mode) & 0x80000000) !== 0,
    size: integer(Number(size), 'file size'),
    mime: String(item.Mime ?? ''),
    created: String(item.Crtime ?? ''),
    modified: String(item.Mtime ?? ''),
    ttlSeconds: Number(item.TtlSec ?? 0),
    chunks,
    raw: item,
  };
}

export class FilerClient {
  private readonly http: Http;

  constructor(options: ClientOptions = {}) {
    this.http = new Http(options.filerUrl ?? 'http://127.0.0.1:8888', options);
  }

  async write(path: string, body: UploadBody, options: WriteOptions = {}): Promise<UploadResult> {
    const { offset, append, maxMB, saveInside, mode } = options;
    if (offset !== undefined) {
      if (append) {
        throw new TypeError('Append and offset are mutually exclusive');
      }
      integer(offset, 'offset');
    }
    if (maxMB !== undefined) {
      integer(maxMB, 'maxMB', 1);
    }
    return this.http.upload(encodedPath(filePath(path)), body, options, {
      ...placement(options),
      maxMB,
      saveInside,
      mode: modeText(mode),
      offset,
      op: append ? 'append' : undefined,
    });
  }

  append(
    path: string,
    body: UploadBody,
    options: Omit<WriteOptions, 'offset' | 'append'> = {},
  ): Promise<UploadResult> {
    return this.write(path, body, { ...options, append: true });
  }

  /** Return the streaming HTTP response. Consume or cancel its body. */
  async get(path: string, options: ReadOptions = {}): Promise<Response> {
    return this.http.get(encodedPath(filePath(path)), options);
  }

  /** Save a path and its current HTTP validator for later range reads on this filer. */
  async reference(path: string, options: RequestOptions = {}): Promise<FileReference> {
    const { size, eTag } = await this.openRangeFile(path, options);
    return Object.freeze({ uri: 'seaweedfs://' + encodedPath(path), size, eTag });
  }

  async openRangeFile(file: string | FileReference, options: RequestOptions = {}): Promise<RangeFile> {
    return typeof file === 'string'
      ? openRangeFile(this, file, options)
      : openRangeFile(this, pathFromReference(file.uri), options, file);
  }

  /** List a directory afresh on each scan, or replay an ordered set of pinned file versions. */
  rangeSource(directory: string, options?: RangeSourceOptions): RangeSource;
  rangeSource(files: readonly FileReference[], options?: RequestOptions): RangeSource;
  rangeSource(input: string | readonly FileReference[], options: RangeSourceOptions = {}): RangeSource {
    return rangeSource(this, input, options);
  }

  async read(path: string, options: ReadOptions = {}): Promise<Buffer> {
    return bytes(await this.get(path, options));
  }

  async stat(path: string, options: RequestOptions = {}): Promise<FileStat> {
    return this.http.stat(encodedPath(path), options);
  }

  async exists(path: string, options: RequestOptions = {}): Promise<boolean> {
    try {
      await this.stat(path, options);
      return true;
    } catch (error) {
      if (error instanceof SeaweedFSError && error.notFound) {
        return false;
      }
      throw error;
    }
  }

  async metadata(
    path: string,
    options: RequestOptions & { resolveManifest?: boolean } = {},
  ): Promise<FilerEntry> {
    const response = await this.http.request(
      'GET',
      encodedPath(path),
      options,
      { metadata: true, resolveManifest: options.resolveManifest },
      { Accept: 'application/json' },
    );
    return entry(await json(response), response);
  }

  async mkdir(path: string, options: RequestOptions & { mode?: number } = {}): Promise<void> {
    return this.http.empty('POST', encodedPath(path, true), options, { mode: modeText(options.mode) });
  }

  async listPage(path = '/', options: ListOptions = {}): Promise<DirectoryPage> {
    const { limit, lastFileName, namePattern, namePatternExclude } = options;
    if (limit !== undefined) {
      integer(limit, 'limit', 1);
    }
    const response = await this.http.request(
      'GET',
      encodedPath(path, true),
      options,
      { limit, lastFileName, namePattern, namePatternExclude },
      { Accept: 'application/json' },
    );
    const data = await json(response);
    if (
      !('Entries' in data) ||
      (data.Entries !== null && !Array.isArray(data.Entries)) ||
      typeof data.ShouldDisplayLoadMore !== 'boolean'
    ) {
      throw malformed(response, 'Invalid directory listing');
    }
    const directory = normalizePath(path);
    const entries = (data.Entries ?? []).map((item) => entry(item, response));
    if (entries.some((item) => item.path === directory || parentPath(item.path) !== directory)) {
      throw malformed(response, 'Filer returned an entry outside the requested directory');
    }
    const cursor = String(data.LastFileName ?? entries.at(-1)?.name ?? '');
    if (
      data.ShouldDisplayLoadMore &&
      (!cursor || Buffer.compare(Buffer.from(cursor), Buffer.from(lastFileName ?? '')) <= 0)
    ) {
      throw malformed(response, 'Filer returned a non-advancing directory cursor');
    }
    return {
      path: directory,
      entries,
      limit: Number(data.Limit ?? entries.length),
      lastFileName: cursor,
      hasMore: data.ShouldDisplayLoadMore,
    };
  }

  async *list(path = '/', options: ListOptions = {}): AsyncGenerator<FilerEntry> {
    let { lastFileName } = options;
    while (true) {
      const page = await this.listPage(path, { ...options, lastFileName });
      for (const item of page.entries) {
        options.signal?.throwIfAborted();
        yield item;
      }
      if (!page.hasMore) {
        return;
      }
      lastFileName = page.lastFileName;
    }
  }

  /** Visit descendants depth first while keeping at most one page per active directory. */
  async *walk(path = '/', options: RequestOptions & { limit?: number } = {}): AsyncGenerator<FilerEntry> {
    const stack = [this.list(path, options)];
    while (stack.length) {
      const next = await stack.at(-1)!.next();
      if (next.done) {
        stack.pop();
      } else {
        yield next.value;
        if (next.value.isDirectory) {
          stack.push(this.list(next.value.path, options));
        }
      }
    }
  }

  async copy(from: string, to: string, options: RequestOptions = {}): Promise<void> {
    return this.http.empty('POST', encodedPath(to, to.endsWith('/')), options, { 'cp.from': filePath(from) });
  }

  async move(from: string, to: string, options: RequestOptions = {}): Promise<void> {
    const source = normalizePath(from);
    if (source === '/') {
      throw new TypeError('The filer root is reserved');
    }
    return this.http.empty('POST', encodedPath(filePath(to)), options, { 'mv.from': source });
  }

  async setTags(path: string, tags: Record<string, string>, options: RequestOptions = {}): Promise<void> {
    return this.http.empty('PUT', encodedPath(path), options, { tagging: '' }, tagHeaders(tags));
  }

  async deleteTags(path: string, names?: string[], options: RequestOptions = {}): Promise<void> {
    if (names?.length === 0) {
      throw new TypeError('Pass tag names or omit names to clear all tags');
    }
    for (const name of names ?? []) {
      tagName(name);
    }
    return this.http.empty('DELETE', encodedPath(path), options, { tagging: names?.join(',') ?? '' });
  }

  async delete(path: string, options: RequestOptions & { recursive?: boolean } = {}): Promise<void> {
    if (normalizePath(path) === '/') {
      throw new TypeError('The filer root is reserved');
    }
    return this.http.empty('DELETE', encodedPath(path), options, { recursive: options.recursive });
  }
}
