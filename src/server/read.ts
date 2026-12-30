import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Database } from './database.js';
import { HttpError } from './errors.js';
import { readData } from './payload.js';
import { matches, type StoredFile } from './store.js';

interface Range {
  start: number;
  end: number;
}

function ranges(header: string, size: number): Range[] {
  const result: Range[] = [];
  const invalid = new HttpError(416, 'Range not satisfiable');
  if (!/^bytes=/i.test(header)) {
    throw invalid;
  }
  const parts = header.slice(6).split(',');
  if (parts.length > 16) {
    throw invalid;
  }
  for (const part of parts) {
    const match = /^(\d*)-(\d*)$/.exec(part.trim());
    if (!match || !(match[1] || match[2])) {
      throw invalid;
    }
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]) + 1, size) : size;
    if (start < end) {
      result.push({ start, end });
    }
  }
  if (!result.length) {
    throw invalid;
  }
  return result;
}

function rangeHeader(range: Range, size: number): string {
  return 'bytes ' + range.start + '-' + (range.end - 1) + '/' + size;
}

function* content(db: Database, file: StoredFile, start: number, end: number) {
  if (file.info.content) {
    yield Buffer.from(file.info.content, 'base64').subarray(start, end);
  } else {
    yield* readData(db, file.chunks, start, end);
  }
}

function* multipart(db: Database, file: StoredFile, parts: Range[], boundary: string) {
  for (const range of parts) {
    yield Buffer.from(
      '--' +
        boundary +
        '\r\nContent-Type: ' +
        file.info.mime +
        '\r\nContent-Range: ' +
        rangeHeader(range, file.info.size) +
        '\r\n\r\n',
    );
    yield* content(db, file, range.start, range.end);
    yield Buffer.from('\r\n');
  }
  yield Buffer.from('--' + boundary + '--\r\n');
}

function notModified(request: IncomingMessage, file: StoredFile): boolean {
  const { etag, modified } = file.info;
  const match = request.headers['if-match'];
  if (match && !matches(match, etag, 'strong')) {
    throw new HttpError(412, 'Read precondition failed');
  }
  const none = request.headers['if-none-match'];
  if (none) {
    return matches(none, etag, 'weak');
  }
  const since = request.headers['if-modified-since'];
  return Boolean(since && Math.floor(modified / 1000) * 1000 <= Date.parse(since));
}

function select(request: IncomingMessage, response: ServerResponse, file: StoredFile): Range[] {
  const { size, etag, modified } = file.info;
  const { range } = request.headers;
  const ifRange = request.headers['if-range'];
  if (
    !range ||
    (ifRange && ifRange !== etag && !(Date.parse(String(ifRange)) >= Math.floor(modified / 1000) * 1000))
  ) {
    return [{ start: 0, end: size }];
  }
  response.setHeader('Content-Range', 'bytes */' + size);
  const parts = ranges(range, size);
  response.statusCode = 206;
  if (parts.length === 1) {
    response.setHeader('Content-Range', rangeHeader(parts[0]!, size));
  } else {
    response.removeHeader('Content-Range');
  }
  return parts;
}

export async function sendFile(
  request: IncomingMessage,
  response: ServerResponse,
  db: Database,
  file: StoredFile,
  filename: string,
): Promise<void> {
  const { info, chunks } = file;
  if (info.etag) {
    response.setHeader('ETag', info.etag);
  }
  response.setHeader('Last-Modified', new Date(info.modified).toUTCString());
  response.setHeader('Accept-Ranges', 'bytes');
  if (notModified(request, file)) {
    response.writeHead(304).end();
    return;
  }
  const parts = select(request, response, file);
  for (const [name, value] of Object.entries(info.tags)) {
    response.setHeader('Seaweed-' + name, value);
  }
  response.setHeader(
    'Content-Disposition',
    "inline; filename*=UTF-8''" + encodeURIComponent(filename).replaceAll("'", '%27'),
  );
  let source;
  if (parts.length === 1) {
    const { start, end } = parts[0]!;
    response.setHeader('Content-Type', info.mime);
    response.setHeader('Content-Length', end - start);
    source = content(db, file, start, end);
  } else {
    const boundary = randomUUID();
    response.setHeader('Content-Type', 'multipart/byteranges; boundary=' + boundary);
    source = multipart(db, file, parts, boundary);
  }
  if (request.method === 'HEAD' || !info.size) {
    response.end();
    return;
  }
  const release = db.pin(new Set(chunks.map((chunk) => chunk.body)));
  try {
    await pipeline(Readable.from(source, { objectMode: false }), response);
  } finally {
    release();
  }
}
