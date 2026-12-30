import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readParquet, readParquetMetadata, writeParquet } from 'parquet-typescript';
import { startSeaweedFS } from 'seaweedfs-typescript/server';
import { FilerClient } from 'seaweedfs-typescript';

test('a projected Parquet scan fetches only selected ranges over HTTP', async (t) => {
  const server = await startSeaweedFS();
  t.after(() => server.close());
  const schema = [
    { name: 'id', type: 'long', required: true },
    { name: 'message', type: 'string' },
  ];
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    id: BigInt(i),
    message: createHash('sha256').update(String(i)).digest('hex'),
  }));
  const data = writeParquet(schema, rows);
  const path = '/events.parquet';
  await server.client.filer.write(path, data);
  let transferred = 0;
  const filer = new FilerClient({
    filerUrl: server.urls.filer,
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (init.method === 'GET') {
        assert.equal(response.status, 206);
        transferred += Number(response.headers.get('content-length'));
      }
      return response;
    },
  });
  const file = await filer.openRangeFile(path);
  assert.equal((await readParquetMetadata(file)).rowCount, 3000n);
  const projection = await readParquet(file, { columns: ['id'] });
  assert.deepEqual(
    projection.map((row) => row.id),
    rows.map((row) => row.id),
  );
  assert.equal('message' in projection[0], false);
  assert.ok(transferred > 0 && transferred < data.length, 'expected a partial download');
});
