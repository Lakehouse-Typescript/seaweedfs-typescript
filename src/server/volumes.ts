import { randomBytes } from 'node:crypto';
import { formatFileId, integer, parseFileId } from '../protocol.js';
import type { Database } from './database.js';
import { HttpError, requireFound } from './errors.js';

export interface Volume {
  id: number;
  collection: string;
  ttl: number;
}

export class Volumes {
  constructor(private readonly db: Database) {}

  private allocate(collection: string, ttl: number, count: number) {
    this.db.sql('INSERT OR IGNORE INTO volumes(collection,ttl) VALUES(?,?)').run(collection, ttl);
    const row = this.db
      .sql('UPDATE volumes SET next_key=next_key+? WHERE collection=? AND ttl=? RETURNING id,next_key')
      .get(count, collection, ttl)!;
    const volumeId = Number(row.id);
    const first = integer(Number(row.next_key), 'next key', 1) - count;
    const cookie = randomBytes(4).readUInt32BE();
    return { volumeId, first, cookie };
  }

  assign(collection: string, ttl: number, count: number): string {
    return this.db.transaction(() => {
      const { volumeId, first, cookie } = this.allocate(collection, ttl, count);
      this.db.sql('INSERT INTO reservations VALUES(?,?,?,?)').run(volumeId, first, first + count - 1, cookie);
      return formatFileId({ volumeId, key: BigInt(first), cookie });
    });
  }

  chunkId(collection: string, ttl: number): string {
    const { volumeId, first, cookie } = this.allocate(collection, ttl, 1);
    return formatFileId({ volumeId, key: BigInt(first), cookie });
  }

  lookup(id: number): Volume {
    return requireFound(
      this.db.sql('SELECT id,collection,ttl FROM volumes WHERE id=?').get(id),
    ) as unknown as Volume;
  }

  reservation(fid: string): Volume {
    const { volumeId, key, cookie } = parseFileId(fid);
    if (key > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new HttpError(404, 'Unknown file ID');
    }
    const row = this.db
      .sql(
        'SELECT cookie,last_key FROM reservations WHERE volume=? AND first_key<=? ORDER BY first_key DESC LIMIT 1',
      )
      .get(volumeId, key);
    if (!row || row.cookie !== cookie || Number(row.last_key) < Number(key)) {
      throw new HttpError(404, 'Unknown file ID');
    }
    return this.lookup(volumeId);
  }

  status() {
    return this.db
      .sql(
        "SELECT v.id AS Id, v.collection AS Collection, v.ttl AS TtlSec, COUNT(n.fid) AS FileCount, COALESCE(SUM(n.size),0) AS Size FROM volumes v LEFT JOIN needles n ON n.fid GLOB (v.id || ',*') GROUP BY v.id",
      )
      .all();
  }
}
