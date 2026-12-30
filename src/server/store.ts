import { createHash } from 'node:crypto';
import { baseName, integer, parentPath, parseFileId } from '../protocol.js';
import { Database } from './database.js';
import { HttpError, requireFound } from './errors.js';
import { Writer, blocks, type Chunk, type Payload } from './payload.js';
import { Volumes } from './volumes.js';

interface Info {
  created: number;
  modified: number;
  mode: number;
  mime: string;
  size: number;
  tags: Record<string, string>;
  collection: string;
  ttl: number;
  etag?: string;
  md5?: string;
  content?: string;
  filename?: string;
}

export interface StoredFile {
  info: Info;
  chunks: Chunk[];
}

export interface WriteSettings {
  mode?: number;
  mime?: string;
  filename?: string;
  modified?: number;
  collection?: string;
  ttl?: number;
  tags: Record<string, string>;
  append?: boolean;
  saveInside?: boolean;
  offset?: number;
  ifMatch?: string;
  ifNoneMatch?: string;
}

export const version = 'seaweedfs-typescript 0.1.0';
const dirBit = 0x80000000;

function directory(now: number, mode: number): Info {
  return {
    created: now,
    modified: now,
    mode: dirBit + mode,
    mime: '',
    size: 0,
    tags: {},
    collection: '',
    ttl: 0,
  };
}

function quoted(text: string): string {
  return '"' + text + '"';
}

export function matches(header: string, etag: string | undefined, comparison: 'strong' | 'weak'): boolean {
  if (header.trim() === '*') {
    return true;
  }
  // Stored validators are strong. Only If-None-Match accepts their weak counterparts.
  return header.split(',').some((item) => {
    const candidate = item.trim();
    return (
      candidate === etag ||
      (comparison === 'weak' && candidate.slice(0, 2) === 'W/' && candidate.slice(2) === etag)
    );
  });
}

function checkPreconditions(settings: WriteSettings, old?: Info): void {
  const { ifMatch, ifNoneMatch } = settings;
  if (
    (ifMatch && (!old || !matches(ifMatch, old.etag, 'strong'))) ||
    (ifNoneMatch && old && matches(ifNoneMatch, old.etag, 'weak'))
  ) {
    throw new HttpError(412, 'Write precondition failed');
  }
}

function buildInfo(settings: WriteSettings, payload: Payload, now: number, old?: Info): Info {
  const offset = settings.append ? (old?.size ?? 0) : (settings.offset ?? 0);
  const end = integer(offset + payload.size, 'file length');
  return {
    created: old?.created ?? now,
    modified: settings.modified ?? now,
    size: Math.max(old?.size ?? 0, end),
    mode: settings.mode ?? old?.mode ?? 0o660,
    collection: settings.collection ?? old?.collection ?? '',
    ttl: settings.ttl ?? old?.ttl ?? 0,
    mime: old?.mime || settings.mime || 'application/octet-stream',
    filename: settings.filename,
    tags: { ...old?.tags, ...settings.tags },
    md5: old || offset ? undefined : payload.md5,
  };
}

function entityTag(
  info: Info,
  payload: Payload,
  volume: boolean,
  previous: Info | undefined,
  offset: number,
): string {
  if (volume) {
    return quoted(payload.parts[0]!.crc);
  }
  if (info.md5) {
    return quoted(Buffer.from(info.md5, 'base64').toString('hex'));
  }
  // Bind a partial write to the exact version and position it changed. Appends stay
  // constant in the number of prior chunks, even when the file is a long-running log.
  const revision = [previous?.etag ?? '', offset, payload.md5, info.size].join(':');
  return quoted(createHash('md5').update(revision).digest('hex'));
}

function extended(tags: Record<string, string>): Record<string, string> | null {
  if (!Object.keys(tags).length) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(tags).map(([key, value]) => {
      const header = ('seaweed-' + key).replace(/(^|-)[a-z]/g, (part) => part.toUpperCase());
      return [header, Buffer.from(value).toString('base64')];
    }),
  );
}

function chunkMetadata(chunk: Chunk) {
  const { volumeId, key, cookie } = parseFileId(chunk.fid);
  return {
    file_id: chunk.fid,
    offset: chunk.offset || undefined,
    size: chunk.size,
    modified_ts_ns: chunk.mtime * 1e6,
    e_tag: chunk.md5,
    fid: { volume_id: volumeId, file_key: Number(key), cookie },
  };
}

function pattern(value: string | null): string | null {
  return value ? value.replaceAll('[', '[[]') : null;
}

export class Store {
  readonly db: Database;
  readonly volumes: Volumes;

  constructor(
    directoryPath: string | undefined,
    private readonly now: () => number,
  ) {
    this.db = new Database(directoryPath);
    this.volumes = new Volumes(this.db);
    if (!this.find('/')) {
      this.save('/', directory(this.now(), 0o755));
    }
  }

  expire(): void {
    const now = this.now();
    if (this.db.sql('SELECT 1 FROM entries WHERE expires<=? LIMIT 1').get(now)) {
      this.db.transaction(() => this.db.sql('DELETE FROM entries WHERE expires<=?').run(now));
    }
  }

  private find(path: string): Info | undefined {
    const row = this.db.sql('SELECT info FROM entries WHERE path=?').get(path);
    return row ? JSON.parse(String(row.info)) : undefined;
  }

  private save(path: string, info: Info): void {
    const parent = path.startsWith('/') && path !== '/' ? parentPath(path) : null;
    const expires = info.ttl ? info.modified + info.ttl * 1000 : null;
    this.db
      .sql(
        'INSERT INTO entries(path,parent,name,info,expires) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET info=excluded.info,expires=excluded.expires',
      )
      .run(path, parent, baseName(path), JSON.stringify(info), expires);
  }

  private ensureDirectory(path: string, mode = 0o755): void {
    const missing: string[] = [];
    while (path !== '/') {
      const info = this.find(path);
      if (info) {
        if (info.mode < dirBit) {
          throw new HttpError(409, 'A file already occupies the directory path');
        }
        break;
      }
      missing.push(path);
      path = parentPath(path);
    }
    for (const key of missing.reverse()) {
      this.save(key, directory(this.now(), key === missing.at(-1) ? mode : 0o755));
    }
  }

  mkdir(path: string, mode?: number): void {
    this.db.transaction(() => this.ensureDirectory(path, mode));
  }

  private chunks(path: string): Chunk[] {
    return this.db.sql('SELECT * FROM needles WHERE path=? ORDER BY rowid').all(path) as unknown as Chunk[];
  }

  private addChunk(path: string, chunk: Chunk): void {
    const { fid, body, origin, offset, size, md5, crc, mtime } = chunk;
    this.db
      .sql('INSERT INTO needles(fid,path,body,origin,offset,size,md5,crc,mtime) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(fid, path, body, origin, offset, size, md5, crc, mtime);
  }

  private attach(path: string, info: Info, payload: Payload, offset: number): void {
    const direct = !path.startsWith('/');
    for (const part of payload.parts) {
      const fid = direct ? path : this.volumes.chunkId(info.collection, info.ttl);
      this.addChunk(path, {
        ...part,
        fid,
        body: payload.body,
        offset: offset + part.origin,
        mtime: info.modified,
      });
    }
  }

  private storeContent(
    path: string,
    old: Info | undefined,
    info: Info,
    settings: WriteSettings,
    payload: Payload,
  ): void {
    const offset = settings.append ? (old?.size ?? 0) : (settings.offset ?? 0);
    if (settings.saveInside) {
      if (offset > 0) {
        throw new HttpError(400, 'Inline storage expects a whole file');
      }
      info.content = Buffer.concat([...blocks(this.db, payload.body, 0, payload.size)]).toString('base64');
      this.db.discard(payload.body);
      return;
    }
    if (settings.offset && old?.content) {
      throw new HttpError(400, 'Offset writes require chunked storage');
    }
    if (settings.append && old?.content) {
      // Promote the previous inline bytes in the same transaction as the append.
      const writer = new Writer(this.db, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      writer.write(Buffer.from(old.content, 'base64'));
      this.attach(path, old, writer.finish(), 0);
    }
    if (payload.size || !path.startsWith('/')) {
      this.attach(path, info, payload, offset);
    } else {
      this.db.discard(payload.body);
    }
  }

  write(path: string, payload: Payload, settings: WriteSettings): { info: Info; unchanged: boolean } {
    this.expire();
    return this.db.transaction(() => {
      const direct = !path.startsWith('/');
      if (!direct) {
        this.ensureDirectory(parentPath(path));
      }
      const old = this.find(path);
      if (old && old.mode >= dirBit) {
        throw new HttpError(409, 'A directory already occupies this path');
      }
      checkPreconditions(settings, old);
      if (
        direct &&
        old &&
        old.md5 === payload.md5 &&
        old.mime === settings.mime &&
        old.filename === settings.filename &&
        JSON.stringify(old.tags) === JSON.stringify(settings.tags) &&
        !old.ttl &&
        settings.modified === undefined
      ) {
        this.db.discard(payload.body);
        return { info: old, unchanged: true };
      }
      const partial = Boolean(settings.append || settings.offset);
      const info = buildInfo(settings, payload, this.now(), partial ? old : undefined);
      info.created = old?.created ?? info.created;
      if (!partial && old) {
        this.db.sql('DELETE FROM needles WHERE path=?').run(path);
      }
      if (!old) {
        this.save(path, info);
      }
      this.storeContent(path, old, info, settings, payload);
      const offset = settings.append ? (old?.size ?? 0) : (settings.offset ?? 0);
      info.etag = entityTag(info, payload, direct, old, offset);
      this.save(path, info);
      return { info, unchanged: false };
    });
  }

  open(path: string, includeChunks = true): StoredFile {
    const info = requireFound(this.find(path));
    return { info, chunks: includeChunks ? this.chunks(path) : [] };
  }

  openVolume(fid: string): StoredFile {
    const chunk = requireFound(
      this.db.sql('SELECT * FROM needles WHERE fid=?').get(fid),
    ) as unknown as Chunk & { path: string };
    const info = requireFound(this.find(chunk.path));
    return {
      info: { ...info, size: chunk.size, etag: quoted(chunk.crc), md5: chunk.md5, modified: chunk.mtime },
      chunks: [{ ...chunk, offset: 0 }],
    };
  }

  metadata(path: string) {
    const { info, chunks } = this.open(path);
    return {
      FullPath: path,
      Mtime: new Date(info.modified).toISOString(),
      Crtime: new Date(info.created).toISOString(),
      Mode: info.mode,
      Uid: 0,
      Gid: 0,
      Mime: info.mime,
      TtlSec: info.ttl,
      Collection: info.collection,
      Replication: '000',
      FileSize: info.size,
      Md5: info.md5 ?? null,
      Content: info.content || null,
      Extended: extended(info.tags),
      chunks: chunks.length ? chunks.map(chunkMetadata) : undefined,
    };
  }

  list(path: string, query: URLSearchParams) {
    const info = requireFound(this.find(path));
    if (info.mode < dirBit) {
      throw new HttpError(409, 'Expected a directory');
    }
    const limit = integer(Number(query.get('limit') || 1000), 'limit', 1, 100000);
    const last = query.get('lastFileName') ?? '';
    const include = pattern(query.get('namePattern'));
    const exclude = pattern(query.get('namePatternExclude'));
    const rows = this.db
      .sql(
        'SELECT path,name FROM entries WHERE parent=? AND name>? AND (? IS NULL OR name GLOB ?) AND (? IS NULL OR name NOT GLOB ?) ORDER BY name LIMIT ?',
      )
      .all(path, last, include, include, exclude, exclude, limit + 1);
    const more = rows.length > limit;
    if (more) {
      rows.pop();
    }
    return {
      Version: version,
      Path: path === '/' ? '' : path,
      Limit: limit,
      Entries: rows.length ? rows.map((row) => this.metadata(String(row.path))) : null,
      LastFileName: rows.at(-1)?.name ?? last,
      ShouldDisplayLoadMore: more,
      EmptyFolder: !rows.length,
    };
  }

  tag(path: string, changes: Record<string, string> | string[]): void {
    const info = requireFound(this.find(path));
    if (Array.isArray(changes)) {
      if (!changes.length) {
        info.tags = {};
      }
      for (const key of changes) {
        delete info.tags[key.toLowerCase()];
      }
    } else {
      info.tags = { ...info.tags, ...changes };
    }
    this.save(path, info);
  }

  private remove(path: string, recursive: boolean): void {
    if (path === '/') {
      throw new HttpError(400, 'The filer root is reserved');
    }
    const info = requireFound(this.find(path));
    if (info.mode >= dirBit) {
      if (!recursive && this.db.sql('SELECT 1 FROM entries WHERE parent=? LIMIT 1').get(path)) {
        throw new HttpError(409, 'Directory is not empty');
      }
      // In SQLite binary order all descendants fall between the slash and the next byte.
      this.db.sql('DELETE FROM entries WHERE path>=? AND path<?').run(path + '/', path + '0');
    }
    this.db.sql('DELETE FROM entries WHERE path=?').run(path);
  }

  delete(path: string, recursive = false): void {
    this.db.transaction(() => this.remove(path, recursive));
  }

  transfer(from: string, to: string, copy: boolean): void {
    if (from === '/' || to === '/' || from === to || to.startsWith(from + '/') || from.startsWith(to + '/')) {
      throw new HttpError(400, 'Choose distinct source and destination paths outside one another');
    }
    this.db.transaction(() => {
      const source = requireFound(this.find(from));
      if (copy && source.mode >= dirBit) {
        throw new HttpError(400, 'Copy expects a file');
      }
      this.ensureDirectory(parentPath(to));
      const target = this.find(to);
      if (target) {
        const directoryTarget = target.mode >= dirBit;
        if (directoryTarget !== source.mode >= dirBit) {
          throw new HttpError(409, 'Incompatible destination');
        }
        this.remove(to, false);
      }
      if (copy) {
        this.save(to, { ...source, created: this.now() });
        for (const chunk of this.chunks(from)) {
          this.addChunk(to, { ...chunk, fid: this.volumes.chunkId(source.collection, source.ttl) });
        }
      } else {
        this.db
          .sql('UPDATE entries SET path=?,parent=?,name=? WHERE path=?')
          .run(to, parentPath(to), baseName(to), from);
        this.db
          .sql(
            'UPDATE entries SET path=?||substr(path,length(?)+1),parent=?||substr(parent,length(?)+1) WHERE path>=? AND path<?',
          )
          .run(to, from, to, from, from + '/', from + '0');
      }
    });
  }
}
