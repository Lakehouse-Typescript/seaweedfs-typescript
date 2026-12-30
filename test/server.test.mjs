import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { startSeaweedFS } from 'seaweedfs-typescript/server';
import { parseFileId, formatFileId } from 'seaweedfs-typescript';

async function embedded(t, options) {
  const server = await startSeaweedFS(options);
  t.after(() => server.close());
  return server;
}

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sw-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('durable paths, copies, identifiers and reservations survive a restart', async (t) => {
  const dir = await directory(t);
  const server = await startSeaweedFS({ directory: dir, chunkSize: 3 });
  const { filer, master, volume } = server.client;
  const assignment = await master.assign({ count: 2, collection: 'images' });
  const second = assignment.fid + '_1';
  try {
    await filer.write('/docs/🫧/index', 'abcd', { tags: { version: 'first' } });
    await filer.append('/docs/🫧/index', 'ef');
    await filer.copy('/docs/🫧/index', '/backup');
    await filer.move('/docs/🫧', '/docs/é');
    await volume.write(assignment, 'old data');
    await assert.rejects(startSeaweedFS({ directory: dir }), /locked|busy/i);
  } finally {
    await Promise.all([server.close(), server.close()]);
  }
  const reopened = await embedded(t, { directory: dir });
  const old = reopened.client;
  assert.equal((await old.filer.read('/docs/é/index')).toString(), 'abcdef');
  assert.equal((await old.filer.stat('/backup')).tags.version, 'first');
  await old.filer.delete('/docs', { recursive: true });
  assert.equal((await old.filer.read('/backup')).toString(), 'abcdef');
  assert.equal((await old.volume.read(assignment.fid)).toString(), 'old data');
  await old.volume.write(second, 'new data');
  assert.equal((await old.volume.read(second)).toString(), 'new data');
  const next = await old.master.assign({ collection: 'images' });
  assert.equal(parseFileId(next.fid).key, parseFileId(assignment.fid).key + 2n);
});

test('failed listener startup releases earlier ports and the database', async (t) => {
  const dir = await directory(t);
  const existing = await embedded(t);
  const occupied = Number(new URL(existing.urls.master).port);
  await assert.rejects(startSeaweedFS({ directory: dir, masterPort: occupied }), { code: 'EADDRINUSE' });
  const server = await embedded(t, { directory: dir });
  await server.client.master.health();
});

test('concurrent append and conditional replacement commit against the latest version', async (t) => {
  const { filer } = (await embedded(t)).client;
  const items = Array.from({ length: 32 }, (_, i) => String(i).padStart(2, '0'));
  await Promise.all(items.map((item) => filer.append('/log', item)));
  const bytes = await filer.read('/log');
  assert.deepEqual(bytes.toString().match(/../g).sort(), items);
  const etag = (await filer.stat('/log')).eTag;
  const results = await Promise.allSettled(
    ['alice', 'bob'].map((value) => filer.write('/log', value, { headers: { 'If-Match': etag } })),
  );
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.status, 412);
  await assert.rejects(filer.write('/log', 'duplicate', { headers: { 'If-None-Match': '*' } }), {
    status: 412,
  });
  assert.match((await filer.read('/log')).toString(), /^(alice|bob)$/);
});

test('failed checksums, oversized bodies and aborted streams leave the old bytes intact', async (t) => {
  const {
    client: { filer },
    urls,
  } = await embedded(t, { maxUploadBytes: 512 * 1024 });
  await filer.write('/target', 'saved');
  await assert.rejects(filer.write('/target', 'bad', { contentMd5: 'wrong' }), { status: 400 });
  await assert.rejects(filer.write('/target', Buffer.alloc(512 * 1024 + 1)), { status: 413 });
  const req = httpRequest(urls.filer + '/target', { method: 'PUT', headers: { 'Content-Length': 500000 } });
  req.on('error', () => {});
  await new Promise((resolve) => req.write(Buffer.alloc(400000), resolve));
  assert.equal((await filer.read('/target')).toString(), 'saved');
  req.destroy();
  assert.equal((await filer.read('/target')).toString(), 'saved');
  assert.equal((await filer.metadata('/target')).chunks.length, 1);
});

test('existing reader keeps its snapshot across overwrite and delete', async (t) => {
  const { filer } = (await embedded(t, { chunkSize: 1024 * 1024 })).client;
  const data = randomBytes(10 * 1024 * 1024 + 93);
  await filer.write('/large', data);
  const response = await filer.get('/large');
  await filer.write('/large', 'replacement');
  assert.equal((await filer.read('/large')).toString(), 'replacement');
  await filer.delete('/large');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
});

test('file and volume TTL are enforced on listing, lookup and read', async (t) => {
  let now = 1800000000000;
  const { filer, volume } = (await embedded(t, { now: () => now })).client;
  await filer.write('/tmp/a', 'temporary', { ttl: '1m' });
  await filer.write('/tmp/b', 'permanent');
  const fid = (await filer.metadata('/tmp/a')).chunks[0].file_id;
  const direct = await volume.upload('temporary', { ttl: '1m' });
  now += 59999;
  assert.equal(await filer.exists('/tmp/a'), true);
  assert.equal((await volume.read(direct.fid)).toString(), 'temporary');
  now++;
  assert.deepEqual(
    (await filer.listPage('/tmp')).entries.map((e) => e.name),
    ['b'],
  );
  assert.equal(await filer.exists('/tmp/a'), false);
  await assert.rejects(volume.read(fid), { status: 404 });
  await assert.rejects(volume.read(direct.fid), { status: 404 });
});

test('overlapping patches and sparse writes match a deterministic byte array model', async (t) => {
  const { filer } = (await embedded(t, { chunkSize: 13 })).client;
  let state = 37;
  const random = (max) => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) % max;
  let expected = Buffer.alloc(0);
  for (let i = 0; i < 100; i++) {
    const offset = 1 + random(380);
    const data = Buffer.alloc(1 + random(64), i + 1);
    await filer.write('/sparse', data, { offset });
    const next = Buffer.alloc(Math.max(expected.length, offset + data.length));
    expected.copy(next);
    data.copy(next, offset);
    expected = next;
    const start = random(expected.length);
    const end = start + random(expected.length - start);
    assert.deepEqual(
      await filer.read('/sparse', { range: { start, end } }),
      expected.subarray(start, end + 1),
    );
  }
  assert.deepEqual(await filer.read('/sparse'), expected);
});

test('tree operations respect path segment boundaries, wildcards, and target types', async (t) => {
  const { filer } = (await embedded(t)).client;
  await filer.write('/a_/child', 'x');
  await filer.write('/a_0/b', 'y');
  await filer.write('/a%/b', 'z');
  await assert.rejects(filer.delete('/a_'), { status: 409 });
  await assert.rejects(filer.write('/a_/child/file', 'oops'), { status: 409 });
  await assert.rejects(filer.write('/a_', 'oops'), { status: 409 });
  await assert.rejects(filer.copy('/a_', '/a'), { status: 400 });
  await assert.rejects(filer.move('/a_', '/a_/new'), { status: 400 });
  await assert.rejects(filer.move('/a_/child', '/a%'), { status: 409 });
  await filer.move('/a_', '/b_');
  assert.equal((await filer.read('/b_/child')).toString(), 'x');
  await filer.delete('/b_', { recursive: true });
  assert.equal((await filer.read('/a_0/b')).toString(), 'y');
  assert.equal((await filer.read('/a%/b')).toString(), 'z');
});

test('multipart form uploads stream one binary file into a directory or volume', async (t) => {
  const { client, urls } = await embedded(t);
  const file = randomBytes(640000);
  const form = new FormData();
  form.append('file', new Blob([file], { type: 'image/png' }), 'photo ü.png');
  const response = await fetch(urls.filer + '/photos/', { method: 'POST', body: form });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { name: 'photo ü.png', size: file.length });
  assert.deepEqual(await client.filer.read('/photos/photo ü.png'), file);
  const { fid } = await client.master.assign();
  const upload = await fetch(urls.volume + '/' + fid, { method: 'POST', body: form });
  assert.equal(upload.status, 201);
  assert.equal((await upload.json()).name, 'photo ü.png');
  assert.deepEqual(await client.volume.read(fid), file);
  form.append('second', new Blob(['extra']), 'b.txt');
  assert.equal((await fetch(urls.filer + '/bad/', { method: 'POST', body: form })).status, 400);
  assert.equal(await client.filer.exists('/bad'), false);
  const broken = await fetch(urls.filer + '/bad', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=abc' },
    body: '--abc\r\n',
  });
  assert.equal(broken.status, 400);
});

test('range responses include correct bounds, date validators, and multipart sections', async (t) => {
  const {
    client: { filer },
    urls,
  } = await embedded(t);
  await filer.write('/x', 'abcdefgh');
  const stat = await filer.stat('/x');
  assert.equal((await filer.get('/x', { ifModifiedSince: stat.lastModified })).status, 304);
  await assert.rejects(filer.get('/x', { ifMatch: '"other"' }), { status: 412 });
  const get = (headers) => fetch(urls.filer + '/x', { headers });
  const multipart = await get({ Range: 'bytes=0-1,5-7' });
  assert.equal(multipart.status, 206);
  assert.match(multipart.headers.get('content-type'), /^multipart\/byteranges/);
  const text = await multipart.text();
  assert.match(text, /bytes 0-1\/8\r\n\r\nab\r\n/);
  assert.match(text, /bytes 5-7\/8\r\n\r\nfgh\r\n/);
  const unsatisfied = await get({ Range: 'bytes=20-' });
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get('content-range'), 'bytes */8');
  const full = await get({ Range: 'bytes=1-2', 'If-Range': '"mismatch"' });
  assert.equal(full.status, 200);
  assert.equal(await full.text(), 'abcdefgh');
});

test('volume cookies and reservations are checked, and file-owned chunks stay immutable', async (t) => {
  const {
    client: { filer, volume, master },
    urls,
  } = await embedded(t);
  const { fid } = await volume.upload('abc');
  const parsed = parseFileId(fid);
  const wrong = formatFileId({ ...parsed, cookie: (parsed.cookie + 1) >>> 0 });
  await assert.rejects(volume.read(wrong), { status: 404 });
  await assert.rejects(volume.write(wrong, 'x'), { status: 404 });
  await assert.rejects(volume.delete(wrong), { status: 404 });
  await filer.write('/x', 'xyz');
  const owned = (await filer.metadata('/x')).chunks[0].file_id;
  await assert.rejects(volume.write(owned, 'bad'), { status: 404 });
  await assert.rejects(volume.delete(owned), { status: 404 });
  assert.equal((await filer.read('/x')).toString(), 'xyz');
  await assert.rejects(master.assign({ replication: '001' }), { status: 400 });
  const status = await (await fetch(urls.volume + '/status')).json();
  assert.equal(status.Volumes[0].FileCount, 2);
  assert.equal(status.Volumes[0].Size, 6);
});

test('raw HTTP visibility and validation of mode, TTL, offsets, and corrupt uploads', async (t) => {
  const {
    client: { filer },
    urls,
  } = await embedded(t);
  const digest = createHash('md5').update('abc').digest('base64');
  await filer.write('/valid', 'abc', { contentMd5: digest, mode: 0o604 });
  assert.equal((await filer.metadata('/valid')).raw.Md5, digest);
  for (const query of [
    'mode=88',
    'ttl=bad',
    'maxMB=0',
    'offset=-1',
    'offset=',
    'offset=1e2',
    'op=unknown',
    'op=append&offset=4',
  ]) {
    const reply = await fetch(urls.filer + '/invalid?' + query, { method: 'PUT', body: 'abc' });
    assert.equal(reply.status, 400, query);
  }
  assert.equal(await filer.exists('/invalid'), false);
  assert.equal((await fetch(urls.filer + '/?recursive=true', { method: 'DELETE' })).status, 400);
  assert.equal((await fetch(urls.filer + '/valid', { method: 'PATCH' })).status, 405);
  assert.equal((await fetch(urls.filer + '/%ff')).status, 400);
  assert.equal((await fetch(urls.volume + '/healthz')).status, 200);
});

test('shutdown interrupts an unfinished write and resolves exactly once', async () => {
  const server = await startSeaweedFS();
  const req = httpRequest(server.urls.filer + '/pending', { method: 'PUT' });
  req.on('error', () => {});
  const closed = once(req, 'close').catch(() => {});
  await new Promise((resolve) => req.write('part', resolve));
  await server.close();
  await closed;
  await server.close();
});

test('browser-style data, array buffers, mixed streaming chunks and multipart payloads', async (t) => {
  const {
    client: { filer, volume, master },
  } = await embedded(t);
  const bytes = Buffer.from('café & tea');
  const web = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  async function* stream() {
    yield 'café';
    yield Buffer.from(' & tea');
  }
  for (const data of [web, stream(), new Blob([bytes]), Uint8Array.from(bytes).buffer]) {
    await filer.write('/unicode', data);
    assert.deepEqual(await filer.read('/unicode'), bytes);
  }
  const mime = 'application/x-www-form-urlencoded';
  for (const data of [new Blob([bytes], { type: mime }), Uint8Array.from(bytes).buffer, bytes]) {
    const { fid } = await volume.upload(data, { contentType: mime });
    assert.deepEqual(await volume.read(fid), bytes);
  }
  const result = await master.submit(new Blob([bytes], { type: 'text/plain' }), { filename: 'café.txt' });
  assert.equal(result.fileName, 'café.txt');
  assert.deepEqual(await volume.read(result.fid), bytes);
});

test('invalid multipart and range requests fail with explicit status codes', async (t) => {
  const {
    client: { filer },
    urls,
  } = await embedded(t, { maxUploadBytes: 16 });
  for (const header of ['other=1-3', 'bytes=', 'bytes=x-y', 'bytes=' + Array(17).fill('1-2').join(',')]) {
    await filer.write('/file', 'initial');
    const result = await fetch(urls.filer + '/file', { headers: { range: header } });
    assert.equal(result.status, 416);
    await result.body.cancel();
  }
  const post = async (body, headers = {}) => fetch(urls.filer + '/file', { method: 'POST', headers, body });
  const missing = new FormData();
  missing.append('name', 'field');
  assert.equal((await post(missing)).status, 400);
  const oversized = new FormData();
  oversized.append('file', new Blob([Buffer.alloc(17)]), 'a');
  assert.equal((await post(oversized)).status, 413);
  assert.equal((await post('x', { 'Content-Type': 'multipart/form-data' })).status, 400);
  assert.equal((await post('x', { 'Content-Encoding': 'gzip' })).status, 415);
  assert.equal((await post('x', { 'Content-Disposition': 'inline; filename="../x"' })).status, 400);
  assert.equal((await filer.read('/file')).toString(), 'initial');
  assert.equal((await fetch(urls.filer + '/file/')).status, 404);
  assert.equal((await fetch(urls.filer + '/x?cp.from=/file&mv.from=/file', { method: 'POST' })).status, 400);
  assert.equal((await fetch(urls.master + '/unknown')).status, 404);
  assert.equal((await fetch(urls.volume + '/1,0100000000', { method: 'PATCH' })).status, 405);
  await assert.rejects(startSeaweedFS({ directory: '' }), TypeError);
});

test('collections are independent and malformed reservations do not create records', async (t) => {
  const {
    client: { master, volume },
  } = await embedded(t);
  const one = await master.assign({ collection: 'one' });
  const two = await master.assign({ collection: 'two' });
  const first = parseFileId(one.fid).volumeId;
  assert.notEqual(first, parseFileId(two.fid).volumeId);
  await assert.rejects(master.lookup(first, { collection: 'two' }), { status: 404 });
  await assert.rejects(volume.write({ ...one, fid: first + ',ffffffffffffffff00000000' }, 'x'), {
    status: 404,
  });
  assert.ok((await master.topology()).Topology.Layouts.every((layout) => layout.writables.length === 1));
  const status = await volume.status(one);
  assert.ok(status.Volumes.every((record) => record.FileCount === 0));
});
