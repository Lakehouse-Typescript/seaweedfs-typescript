import Busboy from 'busboy';
import type { IncomingMessage } from 'node:http';
import { finished } from 'node:stream/promises';
import { baseName, filePath, integer, tagName, ttlSeconds } from '../protocol.js';
import { HttpError } from './errors.js';
import { Writer } from './payload.js';
import type { Store, WriteSettings } from './store.js';

export interface UploadLimits {
  maxUploadBytes: number;
  chunkSize: number;
}

function validateFilename(filename: string): string {
  if (!filename || filename.includes('/') || filename.includes('\\')) {
    throw new HttpError(400, 'Expected a filename');
  }
  return baseName(filePath(filename));
}

function disposition(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }
  const encoded = /(?:^|;)\s*filename\*=UTF-8''([^;]+)/i.exec(value);
  if (encoded) {
    return validateFilename(decodeURIComponent(encoded[1]!));
  }
  const match = /(?:^|;)\s*filename=(?:"([^"]+)"|([^;]+))/i.exec(value);
  if (!match) {
    return undefined;
  }
  return validateFilename((match[1] ?? match[2])!);
}

export function tags(request: IncomingMessage): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.startsWith('seaweed-') && typeof value === 'string') {
      tagName(name.slice(8));
      result[name.slice(8)] = value;
    }
  }
  return result;
}

export function mode(query: URLSearchParams): number | undefined {
  const value = query.get('mode');
  if (value === null) {
    return undefined;
  }
  if (!/^[0-7]{1,4}$/.test(value)) {
    throw new HttpError(400, 'Expected an octal file mode');
  }
  return Number.parseInt(value, 8);
}

export function checkPlacement(query: URLSearchParams): void {
  const replication = query.get('replication');
  if (
    (replication && replication !== '000') ||
    query.get('disk') ||
    query.get('dataCenter') ||
    query.get('rack') ||
    query.get('dataNode')
  ) {
    throw new HttpError(400, 'The embedded node uses local placement and replication 000');
  }
}

function filerSettings(query: URLSearchParams): Partial<WriteSettings> {
  checkPlacement(query);
  const op = query.get('op');
  const offset = query.get('offset');
  if (offset !== null && !/^\d+$/.test(offset)) {
    throw new HttpError(400, 'Expected a nonnegative byte offset');
  }
  if ((op && op !== 'append') || (op && query.has('offset'))) {
    throw new HttpError(400, 'Expected append or offset');
  }
  return {
    mode: mode(query),
    collection: query.get('collection') ?? undefined,
    ttl: query.has('ttl') ? ttlSeconds(query.get('ttl')!) : undefined,
    append: op === 'append',
    offset: offset === null ? undefined : integer(Number(offset), 'offset'),
  };
}

async function multipart(request: IncomingMessage, writer: Writer) {
  let parser;
  try {
    parser = Busboy({
      headers: request.headers,
      defParamCharset: 'utf8',
      limits: { files: 1, fields: 32, fieldSize: 8192 },
    });
  } catch {
    throw new HttpError(400, 'Invalid multipart boundary');
  }
  let file: { filename: string; mime: string } | undefined;
  let failure: unknown;
  parser.on('file', (_field, stream, info) => {
    file = { filename: info.filename ?? '', mime: info.mimeType };
    stream.on('error', () => {
      failure ??= new HttpError(400, 'Incomplete file part');
    });
    stream.on('data', (buffer: Buffer) => {
      if (!failure) {
        try {
          writer.write(buffer);
        } catch (error) {
          failure = error;
        }
      }
    });
  });
  parser.on('filesLimit', () => {
    failure = new HttpError(400, 'Send one file per request');
  });
  const abort = () => parser.destroy(new Error('Upload interrupted'));
  request.once('aborted', abort);
  try {
    await finished(request.pipe(parser), { cleanup: true });
  } catch {
    throw new HttpError(400, 'Incomplete multipart body');
  } finally {
    request.off('aborted', abort);
    request.unpipe(parser);
  }
  if (failure) {
    throw failure;
  }
  if (!file) {
    throw new HttpError(400, 'Expected a multipart file');
  }
  return { filename: validateFilename(file.filename), mime: file.mime };
}

async function receive(request: IncomingMessage, writer: Writer) {
  const mime = request.headers['content-type'] || 'application/octet-stream';
  if (request.method === 'POST' && /^multipart\/form-data\b/i.test(mime)) {
    return multipart(request, writer);
  }
  const filename = disposition(request.headers['content-disposition']);
  for await (const data of request.iterator({ destroyOnReturn: false })) {
    writer.write(data);
  }
  return { filename, mime };
}

export async function upload(
  request: IncomingMessage,
  store: Store,
  target: string,
  query: URLSearchParams,
  limits: UploadLimits,
) {
  if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') {
    throw new HttpError(415, 'Send the original uncompressed bytes');
  }
  const direct = !target.startsWith('/');
  const settings: WriteSettings = {
    tags: tags(request),
    ifMatch: request.headers['if-match'],
    ifNoneMatch: request.headers['if-none-match'],
  };
  let chunkSize = limits.chunkSize;
  if (direct) {
    const { collection, ttl } = store.volumes.reservation(target);
    settings.collection = collection;
    settings.ttl = ttl;
    if (query.has('ts')) {
      settings.modified = integer(Number(query.get('ts')), 'ts', 0, 8640000000000) * 1000;
    }
    chunkSize = Number.MAX_SAFE_INTEGER;
  } else {
    Object.assign(settings, filerSettings(query));
    settings.saveInside = query.get('saveInside') === 'true' || target.startsWith('/etc/');
    if (query.has('maxMB')) {
      chunkSize = integer(Number(query.get('maxMB')), 'maxMB', 1, 0x7fffffff) * 1024 * 1024;
    }
  }
  const limit = settings.saveInside
    ? Math.min(limits.maxUploadBytes, 16 * 1024 * 1024)
    : limits.maxUploadBytes;
  const writer = new Writer(store.db, chunkSize, limit);
  try {
    const { filename, mime } = await receive(request, writer);
    if (!request.complete) {
      throw new HttpError(400, 'Incomplete upload');
    }
    const data = writer.finish(request.headers['content-md5'] as string | undefined);
    let path = target;
    if (target.endsWith('/')) {
      if (!filename) {
        throw new HttpError(400, 'Expected a file name for directory upload');
      }
      path += filename;
    }
    settings.mime = mime;
    if (direct) {
      settings.filename = filename || target;
    }
    const { info, unchanged } = store.write(path, data, settings);
    return {
      unchanged,
      md5: data.md5,
      etag: info.etag,
      body: {
        name: direct ? settings.filename : baseName(path),
        size: info.size,
        eTag: direct ? info.etag?.slice(1, -1) : undefined,
        mime: direct ? mime : undefined,
      },
    };
  } catch (error) {
    store.db.discard(writer.id);
    throw error;
  }
}
