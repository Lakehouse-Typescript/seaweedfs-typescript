import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assignedFileId,
  FilerClient,
  MasterClient,
  VolumeClient,
  SeaweedFS,
  SeaweedFSError,
  parseFileId,
  formatFileId,
} from 'seaweedfs-typescript';

const fid = '3,01637037d6';
const assignment = { fid, count: 1, url: 'private.example:8080', publicUrl: 'public.example' };
const respond = (data) => async () => Response.json(data);

test('file IDs retain full uint64 keys, uint32 cookies and assignment offsets', () => {
  assert.deepEqual(parseFileId(fid), { volumeId: 3, key: 1n, cookie: 0x637037d6 });
  const max = { volumeId: 0xffffffff, key: 0xffffffffffffffffn, cookie: 0xffffffff };
  assert.deepEqual(parseFileId(formatFileId(max)), max);
  assert.equal(formatFileId({ volumeId: 1, key: 0x123n, cookie: 1 }), '1,012300000001');
  assert.equal(assignedFileId(assignment, 0), fid);
  assert.equal(parseFileId(assignedFileId({ ...assignment, count: 3 }, 2)).key, 3n);
  assert.throws(() => assignedFileId(assignment, 1), RangeError);
  assert.throws(() => parseFileId(formatFileId(max) + '_1'), RangeError);
  for (const value of [
    '1,',
    'x,0134567890',
    '1,abcdef01',
    '1,azcdef0123',
    '0,0123456789',
    fid + '?x',
    fid + '/-1',
    fid + '_-1',
  ]) {
    assert.throws(() => parseFileId(value));
  }
});

test('base path and literal names survive URL generation while query fields stay separate', async () => {
  const requests = [];
  const filer = new FilerClient({
    filerUrl: 'https://host.example/api/prefix/',
    headers: { 'X-Default': 'one' },
    fetch: async (url, init) => {
      requests.push({ url, init });
      return Response.json({ size: 2 });
    },
  });
  await filer.write('a//b %#?+/名字', new Uint8Array([1, 2]), {
    mode: 0o604,
    offset: 8,
    maxMB: 4,
    fsync: true,
    collection: 'a&b',
    ttl: '2M',
    replication: '001',
    dataCenter: 'one',
    rack: 'two',
    dataNode: 'three',
    disk: 'ssd',
    headers: { 'X-Default': 'two' },
    tags: { source: 's' },
  });
  const [{ url, init }] = requests;
  assert.equal(url.pathname, '/api/prefix/a/b%20%25%23%3F%2B/%E5%90%8D%E5%AD%97');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    mode: '0604',
    offset: '8',
    maxMB: '4',
    fsync: 'true',
    collection: 'a&b',
    ttl: '2M',
    replication: '001',
    dataCenter: 'one',
    rack: 'two',
    dataNode: 'three',
    disk: 'ssd',
  });
  assert.equal(init.headers.get('X-Default'), 'two');
  assert.equal(init.headers.get('Seaweed-Source'), 's');
  assert.equal(init.method, 'PUT');
});

test('validation stops invalid paths, placement, tag names and ranges before transport', async () => {
  let sent = 0;
  const { filer, master, volume } = new SeaweedFS({
    fetch: async () => {
      sent++;
      throw new Error('Unexpected transport');
    },
  });
  for (const path of ['', '/', 'x/../a', '/./x', 'a/', 'a\\b', 'a\nb', '/bad\ud800']) {
    await assert.rejects(filer.read(path), TypeError);
  }
  for (const range of [{ start: -1 }, { start: 5, end: 4 }, { start: 1.25 }, { suffix: 0 }]) {
    await assert.rejects(filer.read('a', { range }), RangeError);
  }
  for (const action of [
    () => filer.write('/x', 'a', { offset: 1, append: true }),
    () => filer.write('/x', 'a', { mode: 0o10000 }),
    () => filer.delete('/'),
    () => filer.setTags('/x', { 'bad name': 'x' }),
    () => filer.deleteTags('/x', []),
    () => filer.write('/x', 'a', { ttl: 'invalid' }),
    () => filer.listPage('/', { limit: 0 }),
    () => master.assign({ count: 0 }),
    () => master.assign({ replication: '01' }),
    () => master.lookup('a'),
    () => volume.delete('missing'),
    () => volume.write(assignment, 'a', { filename: '../bad' }),
  ]) {
    await assert.rejects(async () => action());
  }
  assert.equal(sent, 0);
  assert.throws(() => new FilerClient({ filerUrl: 'file:///tmp' }));
  assert.throws(() => new FilerClient({ filerUrl: 'https://example.com?prefix=a' }));
  assert.throws(() => new FilerClient({ timeoutMs: -1 }));
});

test('read discovery requests a scoped token, tries a replica and isolates endpoint headers', async () => {
  const seen = [];
  const client = new VolumeClient({
    masterUrl: 'https://master.example/api',
    headers: { Authorization: 'master-only', 'X-Master': 'master' },
    volumeHeaders: { 'X-Volume': 'explicit' },
    preferPublicUrl: true,
    fetch: async (url, init) => {
      seen.push(url.host);
      if (url.host === 'master.example') {
        assert.equal(init.headers.get('Authorization'), 'master-only');
        assert.equal(url.pathname, '/api/dir/lookup');
        assert.equal(url.searchParams.get('fileId'), fid);
        assert.equal(url.searchParams.get('read'), 'yes');
        return Response.json(
          { locations: [assignment, { url: 'other.example:8080' }] },
          { headers: { Authorization: 'Bearer read' } },
        );
      }
      assert.equal(init.headers.get('Authorization'), 'Bearer read');
      assert.equal(init.headers.get('X-Master'), null);
      assert.equal(init.headers.get('X-Volume'), 'explicit');
      assert.equal(url.protocol, 'https:');
      if (url.host === 'public.example') {
        return new Response('unavailable', { status: 503 });
      }
      return new Response('ok');
    },
  });
  assert.equal((await client.read(fid)).toString(), 'ok');
  assert.deepEqual(seen, ['master.example', 'public.example', 'other.example:8080']);
});

test('assignment authorization and volume URL mapping apply to a single write', async () => {
  const calls = [];
  const volume = new VolumeClient({
    volumeUrl: (location) => 'https://proxy.example/' + location.publicUrl,
    fetch: async (url, init) => {
      calls.push(url.pathname);
      if (url.pathname === '/dir/assign') {
        assert.equal(url.searchParams.get('collection'), 'docs');
        assert.equal(init.headers.has('x-custom'), false);
        return Response.json(assignment, { headers: { Authorization: 'Bearer upload' } });
      }
      assert.equal(init.headers.get('Authorization'), 'Bearer upload');
      assert.equal(init.headers.get('x-custom'), 'data');
      return Response.json({ size: 1 });
    },
  });
  assert.equal((await volume.upload('x', { collection: 'docs', headers: { 'X-Custom': 'data' } })).fid, fid);
  assert.deepEqual(calls, ['/dir/assign', '/public.example/' + fid]);
});

test('timeout and caller cancellation retain their reasons', async () => {
  const fetch = async (_url, init) => {
    await delay(500, undefined, { signal: init.signal }).catch(() => init.signal.throwIfAborted());
    return new Response('late');
  };
  const filer = new FilerClient({ fetch, timeoutMs: 10 });
  await assert.rejects(filer.read('/slow'), { name: 'TimeoutError' });
  const controller = new AbortController();
  const promise = filer.read('/slow', { signal: controller.signal });
  controller.abort(new Error('cancelled by caller'));
  await assert.rejects(promise, /cancelled by caller/);
});

test('readers reject incorrect ranges, preserve 304, and surface structured HTTP errors', async () => {
  for (const response of [
    new Response('whole'),
    new Response('xx', { status: 206, headers: { 'content-range': 'bytes 1-2/4' } }),
  ]) {
    const filer = new FilerClient({ fetch: async () => response });
    await assert.rejects(filer.read('/x', { range: { start: 0, end: 1 } }), /requested byte range/);
  }
  const filer = new FilerClient({ fetch: async () => new Response(null, { status: 304 }) });
  assert.equal((await filer.get('/x')).status, 304);
  await assert.rejects(filer.read('/x'), { status: 304 });
  const broken = new FilerClient({
    fetch: async () => Response.json({ error: 'try again' }, { status: 503 }),
  });
  await assert.rejects(broken.exists('/object'), (error) => {
    assert.ok(error instanceof SeaweedFSError);
    assert.equal(error.status, 503);
    assert.equal(error.method, 'HEAD');
    assert.match(error.url, /\/object$/);
    assert.match(error.message, /try again/);
    return true;
  });
  const huge = new FilerClient({ fetch: async () => new Response('a'.repeat(1e5), { status: 500 }) });
  await assert.rejects(huge.read('/large'), (error) => error.message.length < 4200);
});

test('directory iteration stops on bad cursors or incorrect ancestry and preserves precise wire integers', async () => {
  const child = { FullPath: '/docs/a', Mode: 420 };
  for (const listing of [
    { Entries: [child], ShouldDisplayLoadMore: true, LastFileName: 'a' },
    { Entries: [{ ...child, FullPath: '/wrong/file' }], ShouldDisplayLoadMore: false },
    { Entries: null, ShouldDisplayLoadMore: true, LastFileName: '' },
    { Path: '/docs' },
  ]) {
    const filer = new FilerClient({ fetch: respond(listing) });
    await assert.rejects(Array.fromAsync(filer.list('/docs')), SeaweedFSError);
  }
  const filer = new FilerClient({
    fetch: async () =>
      new Response(
        '{"FullPath":"/doc","Mode":432,"Inode":18446744073709551615,"chunks":[{"file_id":"1,0123456789","offset":3,"size":5}]}',
      ),
  });
  const entry = await filer.metadata('/doc');
  assert.equal(entry.raw.Inode, '18446744073709551615');
  assert.equal(entry.size, 8);
});

test('invalid metadata, assignment, lookup and upload responses have actionable failures', async () => {
  for (const body of ['not JSON', '[]', '{"error":"logical failure"}', '{}']) {
    const fetch = async () => new Response(body);
    const { master, filer } = new SeaweedFS({ fetch });
    await assert.rejects(master.assign(), SeaweedFSError);
    await assert.rejects(master.lookup(1), SeaweedFSError);
    await assert.rejects(master.status(), SeaweedFSError);
    await assert.rejects(filer.metadata('/x'), SeaweedFSError);
  }
  const badMaster = new MasterClient({ fetch: respond({ locations: [{}] }) });
  await assert.rejects(badMaster.lookup(1), /volume location/);
  const badFiler = new FilerClient({ fetch: respond({ size: -1 }) });
  await assert.rejects(badFiler.write('/x', 'x'), /upload size/);
});

test('upload receipts and byte ranges reject short data even when the server reports success', async () => {
  for (const data of [{ size: 2 }, { size: 3, name: 1 }, { size: 3, eTag: true }]) {
    const filer = new FilerClient({ fetch: respond(data) });
    await assert.rejects(filer.write('/short', 'abc'), SeaweedFSError);
  }
  await assert.rejects(new FilerClient({ fetch: respond({}) }).write('/missing', ''), /receipt/);
  for (const headers of [
    { 'content-range': 'bytes 1-2/4' },
    { 'content-range': 'bytes 1-2/4', 'content-length': '1' },
    { 'content-range': 'bytes 1-2/9999999999999999999' },
  ]) {
    const filer = new FilerClient({ fetch: async () => new Response('b', { status: 206, headers }) });
    await assert.rejects(filer.read('/short', { range: { start: 1, end: 2 } }), SeaweedFSError);
  }
});

test('a missing upload body cannot turn a mistake into an empty overwrite', async () => {
  let requests = 0;
  const { master, filer, volume } = new SeaweedFS({
    fetch: async () => {
      requests++;
      return Response.json({});
    },
  });
  for (const value of [undefined, null, 42, {}, new URLSearchParams('a=1')]) {
    await assert.rejects(filer.write('/data', value), TypeError);
    await assert.rejects(volume.upload(value), TypeError);
    await assert.rejects(master.submit(value, { filename: 'file' }), TypeError);
  }
  await assert.rejects(filer.move('/', '/backup'), TypeError);
  await assert.rejects(master.submit('data', { filename: '../x' }), TypeError);
  assert.equal(requests, 0);
});

test('client response validation covers discovery, metadata and multipart submission', async () => {
  const { master, volume, filer } = new SeaweedFS({ fetch: respond({ size: 1 }) });
  await assert.rejects(master.submit('x', { filename: 'data' }), /submit response/);
  await assert.rejects(volume.status(assignment), /volume status/);
  await assert.rejects(master.topology(), /topology/);
  await assert.rejects(volume.write(assignment, 'x', { ts: -1 }), RangeError);
  await assert.rejects(filer.metadata('/data'), /entry/);
  const bad = new FilerClient({ fetch: respond({ FullPath: '/bad', Mode: 420, chunks: [{ size: 1 }] }) });
  await assert.rejects(bad.metadata('/bad'), /chunks/);
  assert.throws(() => formatFileId({ volumeId: 1, key: -1n, cookie: 1 }), RangeError);
});

test('directory iterators honor cancellation mid-page', async () => {
  const filer = new FilerClient({
    fetch: respond({
      Entries: ['a', 'b'].map((name) => ({ FullPath: '/' + name, Mode: 420 })),
      ShouldDisplayLoadMore: false,
    }),
  });
  const controller = new AbortController();
  const it = filer.list('/', { signal: controller.signal });
  assert.equal((await it.next()).value.name, 'a');
  controller.abort();
  await assert.rejects(it.next(), { name: 'AbortError' });
});
