import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSeaweedFS } from 'seaweedfs-typescript/server';

const directory = await mkdtemp(join(tmpdir(), 'seaweedfs-stream-'));
const size = 128 * 1024 * 1024 + 17;
const server = await startSeaweedFS({ directory });
const expected = createHash('sha256');
const received = createHash('sha256');
async function* source() {
  for (let offset = 0; offset < size; offset += 65536) {
    const chunk = Buffer.alloc(Math.min(65536, size - offset), (offset / 65536) % 251);
    expected.update(chunk);
    yield chunk;
  }
}
try {
  const { filer } = server.client;
  const result = await filer.write('/large', source());
  assert.equal(result.size, size);
  const { body } = await filer.get('/large');
  let seen = 0;
  for await (const chunk of body) {
    received.update(chunk);
    seen += chunk.byteLength;
  }
  assert.equal(seen, size);
  assert.equal(received.digest('hex'), expected.digest('hex'));
  const tail = await filer.read('/large', { range: { suffix: 17 } });
  assert.deepEqual(tail, Buffer.alloc(17, 2048 % 251));
  console.log('Matched', seen, 'bytes and the final 17-byte range.');
} finally {
  await server.close();
  await rm(directory, { recursive: true, force: true });
}
