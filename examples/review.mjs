import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataFrame, writeParquetStream } from 'polars-typescript';
import { startSeaweedFS } from 'seaweedfs-typescript/server';
import { reportRuntime, summarize } from './report-tools.mjs';

const dir = await mkdtemp(join(tmpdir(), 'sales-'));
const database = join(dir, 'review.sqlite');
const server = await startSeaweedFS();
const { filer } = server.client;
let runtime = reportRuntime(database, filer);
try {
  const files = [];
  for (const [index, store] of ['Berlin', '東京'].entries()) {
    const base = 9007199254740993n + BigInt(2 * index);
    const frame = new DataFrame({
      order_id: [base, base + 1n],
      store: [store, store],
      units: [1, 2 + index],
      unit_cents: [499, 250],
      note: [null, 'gift'],
      payload: ['first', 'second'],
    });
    const path = '/sales/raw/' + store + '.parquet';
    await filer.write(path, writeParquetStream(frame));
    files.push(await filer.reference(path));
  }

  const { id } = runtime.create({ harness: 'review', tools: ['publish'] });
  const request = await runtime.run(id, JSON.stringify(files));
  assert.deepEqual(request.session.pending.call.arguments.files, files);
  runtime.close();

  runtime = reportRuntime(database, filer);
  const pending = runtime.get(id).pending;
  await runtime.resolve(id, pending.id, 'allow');
  const receipts = runtime.artifacts(id);
  assert.equal(receipts[0].rows, 2);
  const totals = await summarize(filer, receipts);
  assert.deepEqual(totals, [
    { store: 'Berlin', orders: 1, cents: 500 },
    { store: '東京', orders: 1, cents: 750 },
  ]);
  console.table(totals);
} finally {
  runtime.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
}
