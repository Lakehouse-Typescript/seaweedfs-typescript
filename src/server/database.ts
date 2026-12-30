import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const schema = `
CREATE TABLE IF NOT EXISTS volumes (
  id INTEGER PRIMARY KEY, collection TEXT NOT NULL, ttl INTEGER NOT NULL,
  next_key INTEGER NOT NULL DEFAULT 1, UNIQUE(collection,ttl)
);
CREATE TABLE IF NOT EXISTS reservations (
  volume INTEGER NOT NULL REFERENCES volumes, first_key INTEGER NOT NULL,
  last_key INTEGER NOT NULL, cookie INTEGER NOT NULL, PRIMARY KEY(volume,first_key)
);
CREATE TABLE IF NOT EXISTS entries (
  path TEXT PRIMARY KEY, parent TEXT, name TEXT NOT NULL, info TEXT NOT NULL, expires INTEGER
);
CREATE INDEX IF NOT EXISTS children ON entries(parent,name);
CREATE INDEX IF NOT EXISTS expiry ON entries(expires) WHERE expires IS NOT NULL;
CREATE TABLE IF NOT EXISTS payloads (id INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS blocks (
  body INTEGER REFERENCES payloads ON DELETE CASCADE, pos INTEGER, data BLOB NOT NULL,
  PRIMARY KEY(body,pos)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS needles (
  fid TEXT PRIMARY KEY, path TEXT NOT NULL REFERENCES entries(path) ON DELETE CASCADE ON UPDATE CASCADE,
  body INTEGER NOT NULL REFERENCES payloads, origin INTEGER NOT NULL, offset INTEGER NOT NULL,
  size INTEGER NOT NULL, md5 TEXT NOT NULL, crc TEXT NOT NULL, mtime INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks ON needles(path);
CREATE INDEX IF NOT EXISTS refs ON needles(body);
CREATE TABLE IF NOT EXISTS retired (body INTEGER PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS retire AFTER DELETE ON needles BEGIN
  INSERT OR IGNORE INTO retired VALUES (old.body);
END;
PRAGMA user_version=1;
`;

/** A server owns its database for its lifetime. Readers pin immutable blocks across metadata changes. */
export class Database {
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private readonly readers = new Map<number, number>();

  constructor(directory?: string) {
    if (directory) {
      mkdirSync(directory, { recursive: true });
    }
    const db = (this.db = new DatabaseSync(directory ? join(directory, 'seaweedfs.sqlite') : ':memory:'));
    try {
      db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA foreign_keys=ON; BEGIN EXCLUSIVE; COMMIT;');
      const version = db.prepare('PRAGMA user_version').get()!.user_version;
      if (version !== 0 && version !== 1) {
        throw new Error('Unsupported SeaweedFS storage version ' + version);
      }
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      db.exec(schema);
      // The lifetime lock makes it safe to discard staging blocks left by a process exit.
      db.exec(
        'DELETE FROM payloads WHERE NOT EXISTS(SELECT 1 FROM needles WHERE body=payloads.id); DELETE FROM retired',
      );
    } catch (error) {
      db.close();
      throw error;
    }
  }

  sql(query: string): StatementSync {
    let statement = this.cache.get(query);
    if (!statement) {
      statement = this.db.prepare(query);
      this.cache.set(query, statement);
    }
    return statement;
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.collect();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private collect(): void {
    for (const row of this.sql('SELECT body FROM retired').all()) {
      const id = Number(row.body);
      if (!this.readers.has(id)) {
        this.discard(id);
        this.sql('DELETE FROM retired WHERE body=?').run(id);
      }
    }
  }

  discard(id: number): void {
    this.sql('DELETE FROM payloads WHERE id=? AND NOT EXISTS(SELECT 1 FROM needles WHERE body=?)').run(
      id,
      id,
    );
  }

  pin(ids: Set<number>): () => void {
    for (const id of ids) {
      this.readers.set(id, (this.readers.get(id) ?? 0) + 1);
    }
    return () => {
      for (const id of ids) {
        const count = this.readers.get(id)!;
        if (count === 1) {
          this.readers.delete(id);
        } else {
          this.readers.set(id, count - 1);
        }
      }
      if (this.sql('SELECT 1 FROM retired LIMIT 1').get()) {
        this.transaction(() => {});
      }
    };
  }

  close(): void {
    this.db.close();
  }
}
