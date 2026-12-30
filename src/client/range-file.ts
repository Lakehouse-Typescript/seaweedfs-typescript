import { integer } from '../protocol.js';
import { bytes, malformed } from './http.js';
import type { FileStat, ReadOptions, RequestOptions } from './types.js';

export interface RangeFile {
  readonly size: number;
  readonly eTag: string;
  /** Fetch exactly length bytes. The file must still match the ETag seen at open time. */
  read(offset: number, length: number, signal?: AbortSignal): Promise<Buffer>;
  readRange(offset: number, length: number, signal?: AbortSignal): Promise<Buffer>;
}

interface Source {
  stat(key: string, options: RequestOptions): Promise<FileStat>;
  get(key: string, options: ReadOptions): Promise<Response>;
}

export async function openRangeFile(
  source: Source,
  key: string,
  options: RequestOptions,
  version?: Pick<RangeFile, 'size' | 'eTag'>,
): Promise<RangeFile> {
  const { signal: original } = options;
  original?.throwIfAborted();
  const headers = new Headers(options.headers);
  const { size, eTag } = version ?? (await source.stat(key, { headers, signal: original }));
  if (
    size === undefined ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof eTag !== 'string' ||
    !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(eTag)
  ) {
    throw new Error('A range file requires a known size and a strong ETag');
  }
  const read = async (offset: number, length: number, signal?: AbortSignal): Promise<Buffer> => {
    const active = original && signal ? AbortSignal.any([original, signal]) : (signal ?? original);
    active?.throwIfAborted();
    integer(offset, 'offset', 0, size);
    integer(length, 'length', 0, size - offset);
    if (!length) {
      return Buffer.alloc(0);
    }
    const response = await source.get(key, {
      headers,
      signal: active,
      ifMatch: eTag,
      range: { start: offset, end: offset + length - 1 },
    });
    if (
      response.headers.get('etag') !== eTag ||
      !response.headers.get('content-range')?.endsWith('/' + size)
    ) {
      await response.body?.cancel();
      throw malformed(response, 'File changed during a range read');
    }
    return bytes(response);
  };
  return Object.freeze({ size, eTag, read, readRange: read });
}
