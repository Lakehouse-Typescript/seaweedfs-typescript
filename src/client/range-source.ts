import { encodedPath, filePath, normalizePath } from '../protocol.js';
import type { FilerClient } from './filer.js';
import type { RangeFile } from './range-file.js';
import type { RequestOptions } from './types.js';

/** A JSON-safe location relative to a configured filer, with the exact HTTP ETag. */
export interface FileReference {
  readonly uri: string;
  readonly size: number;
  readonly eTag: string;
}

export interface RangeSourceOptions extends RequestOptions {
  /** Match file names, including the leading dot for an extension. */
  suffix?: string;
  /** Visit child directories depth first. */
  recursive?: boolean;
  /** Directory page size. */
  limit?: number;
}

export type RangeSource = (options?: { signal?: AbortSignal }) => AsyncGenerator<RangeFile>;

export function pathFromReference(uri: string): string {
  const prefix = 'seaweedfs://';
  if (typeof uri !== 'string' || !uri.startsWith(prefix + '/')) {
    throw new TypeError('Expected a filer-relative seaweedfs:/// URI');
  }
  const path = filePath(decodeURIComponent(uri.slice(prefix.length)));
  if (prefix + encodedPath(path) !== uri) {
    throw new TypeError('Expected a canonical filer URI');
  }
  return path;
}

export function rangeSource(
  client: FilerClient,
  input: string | readonly FileReference[],
  options: RangeSourceOptions,
): RangeSource {
  const { signal: original, limit, recursive, suffix } = options;
  const headers = new Headers(options.headers);
  const selection =
    typeof input === 'string'
      ? normalizePath(input)
      : input.map(({ uri, size, eTag }) => ({ uri, size, eTag }));
  return async function* ({ signal } = {}) {
    const active = original && signal ? AbortSignal.any([original, signal]) : (signal ?? original);
    active?.throwIfAborted();
    const request = { headers, signal: active };
    if (typeof selection !== 'string') {
      for (const file of selection) {
        yield await client.openRangeFile(file, request);
      }
      return;
    }
    const page = { ...request, limit };
    const entries = recursive ? client.walk(selection, page) : client.list(selection, page);
    for await (const entry of entries) {
      active?.throwIfAborted();
      if (!entry.isDirectory && (!suffix || entry.name.endsWith(suffix))) {
        yield await client.openRangeFile(entry.path, request);
      }
    }
  };
}
