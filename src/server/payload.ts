import { createHash } from 'node:crypto';
import type { Database } from './database.js';
import { HttpError } from './errors.js';

const blockSize = 256 * 1024;
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0x82f63b78 : 0);
  }
  return value;
});

export interface Part {
  origin: number;
  size: number;
  md5: string;
  crc: string;
}

export interface Chunk extends Part {
  fid: string;
  body: number;
  offset: number;
  mtime: number;
}

export interface Payload {
  body: number;
  size: number;
  md5: string;
  parts: Part[];
}

export class Writer {
  readonly id: number;
  private readonly digest = createHash('md5');
  private readonly parts: Part[] = [];
  private partDigest = createHash('md5');
  private crc = -1;
  private origin = 0;
  private length = 0;
  private buffer = Buffer.alloc(0);

  constructor(
    private readonly db: Database,
    private readonly maxChunk: number,
    private readonly limit: number,
  ) {
    this.id = Number(db.sql('INSERT INTO payloads DEFAULT VALUES').run().lastInsertRowid);
  }

  write(data: Buffer): void {
    if (this.length + data.length > this.limit) {
      throw new HttpError(413, 'Upload exceeds the configured size limit');
    }
    this.digest.update(data);
    let pos = 0;
    while (pos < data.length) {
      const used = this.length % blockSize;
      const take = Math.min(blockSize - used, data.length - pos, this.maxChunk - (this.length - this.origin));
      const slice = data.subarray(pos, pos + take);
      if (used + take > this.buffer.length) {
        const capacity = Math.min(blockSize, Math.max(4096, used + take, this.buffer.length * 2));
        const next = Buffer.allocUnsafe(capacity);
        this.buffer.copy(next, 0, 0, used);
        this.buffer = next;
      }
      slice.copy(this.buffer, used);
      this.partDigest.update(slice);
      let checksum = this.crc;
      for (let index = 0; index < slice.length; index++) {
        checksum = crcTable[(checksum ^ slice[index]!) & 255]! ^ (checksum >>> 8);
      }
      this.crc = checksum;
      this.length += take;
      pos += take;
      if (used + take === blockSize) {
        this.flush(blockSize);
      }
      if (this.length - this.origin === this.maxChunk) {
        this.finishPart();
      }
    }
  }

  private flush(size: number): void {
    this.db
      .sql('INSERT INTO blocks(body,pos,data) VALUES(?,?,?)')
      .run(this.id, this.length - size, this.buffer.subarray(0, size));
  }

  private finishPart(): void {
    const crc = (~this.crc >>> 0).toString(16).padStart(8, '0');
    this.parts.push({
      origin: this.origin,
      size: this.length - this.origin,
      md5: this.partDigest.digest('base64'),
      crc,
    });
    this.origin = this.length;
    this.crc = -1;
    this.partDigest = createHash('md5');
  }

  finish(expected?: string): Payload {
    const md5 = this.digest.digest('base64');
    if (expected !== undefined && md5 !== expected) {
      throw new HttpError(400, 'Content-MD5 mismatch');
    }
    if (this.length % blockSize) {
      this.flush(this.length % blockSize);
    }
    if (this.origin < this.length || !this.length) {
      this.finishPart();
    }
    return { body: this.id, size: this.length, md5, parts: this.parts };
  }
}

interface Span {
  start: number;
  end: number;
  body: number;
  origin: number;
}

/** Overlay newer writes on older extents. End offsets are exclusive throughout the storage layer. */
function spans(chunks: Chunk[]): Span[] {
  const result: Span[] = [];
  for (const { offset: start, size, body, origin } of chunks) {
    if (!size) {
      continue;
    }
    const end = start + size;
    const next: Span = { start, end, body, origin };
    if (!result.length || result.at(-1)!.end <= start) {
      result.push(next);
      continue;
    }
    const first = result.findIndex((s) => s.end > start);
    let last = first;
    while (last < result.length && result[last]!.start < end) {
      last++;
    }
    const left = result[first]!;
    const right = result[last - 1];
    const pieces = [next];
    if (left.start < start) {
      pieces.unshift({ ...left, end: start });
    }
    if (right && right.end > end) {
      pieces.push({ ...right, start: end, origin: right.origin + end - right.start });
    }
    result.splice(first, last - first, ...pieces);
  }
  return result;
}

function* zeroes(size: number): Generator<Buffer> {
  while (size > 0) {
    const length = Math.min(blockSize, size);
    yield Buffer.alloc(length);
    size -= length;
  }
}

export function* blocks(db: Database, body: number, start: number, end: number): Generator<Uint8Array> {
  const get = db.sql('SELECT data FROM blocks WHERE body=? AND pos=?');
  while (start < end) {
    const pos = start - (start % blockSize);
    const data = get.get(body, pos)?.data;
    if (!(data instanceof Uint8Array) || data.length <= start - pos) {
      throw new Error('Missing payload block');
    }
    yield data.subarray(start - pos, Math.min(data.length, end - pos));
    start = pos + data.length;
  }
}

export function* readData(db: Database, chunks: Chunk[], start: number, end: number): Generator<Uint8Array> {
  let cursor = start;
  for (const span of spans(chunks)) {
    if (span.start >= end) {
      break;
    }
    if (span.end <= cursor) {
      continue;
    }
    if (cursor < span.start) {
      yield* zeroes(span.start - cursor);
    }
    const from = span.origin + Math.max(0, cursor - span.start);
    cursor = Math.min(span.end, end);
    yield* blocks(db, span.body, from, span.origin + cursor - span.start);
  }
  yield* zeroes(end - cursor);
}
