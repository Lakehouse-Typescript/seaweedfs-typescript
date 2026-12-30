import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FilerClient } from 'seaweedfs-typescript';
import { startSeaweedFS } from 'seaweedfs-typescript/server';

async function fixture(t) {
  const server = await startSeaweedFS();
  t.after(() => server.close());
  const seen = [];
  const filer = new FilerClient({
    filerUrl: server.urls.filer,
    fetch: async (url, init) => {
      seen.push([init.method, url.pathname, init.headers.get('if-match'), init.headers.get('x-scan')]);
      return fetch(url, init);
    },
  });
  return { filer, seen };
}

async function values(files) {
  const rows = [];
  for await (const file of files) {
    rows.push(String(await file.read(0, file.size)));
  }
  return rows;
}

test('a directory source is lazy, paginated and relisted for each action', async (t) => {
  const { filer, seen } = await fixture(t);
  await filer.write('/data/a.parquet', 'a');
  await filer.write('/data/b.txt', 'ignored');
  await filer.write('/data/c/d.parquet', 'nested');
  const headers = new Headers({ 'X-Scan': 'v1' });
  const scan = filer.rangeSource('/data', { suffix: '.parquet', limit: 1, recursive: true, headers });
  headers.set('X-Scan', 'later');
  seen.length = 0;
  const it = scan();
  assert.equal(seen.length, 0);
  assert.equal((await it.next()).value.size, 1);
  await it.return();
  assert.deepEqual(
    seen.map(([method, path]) => [method, path]),
    [
      ['GET', '/data/'],
      ['HEAD', '/data/a.parquet'],
    ],
  );
  assert.deepEqual(await values(scan()), ['a', 'nested']);
  assert.ok(seen.every((r) => r[3] === 'v1'));
  assert.ok(seen.every((r) => !r[1].endsWith('.txt')));
  await filer.write('/data/e.parquet', 'e');
  assert.deepEqual(await values(scan()), ['a', 'nested', 'e']);
  assert.deepEqual(await values(filer.rangeSource('/data', { suffix: '.parquet' })()), ['a', 'e']);
});

test('saved references replay in order, skip HEAD and pin exact versions', async (t) => {
  const { filer, seen } = await fixture(t);
  const path = '/reports/東京 + # ? %2F.parquet';
  await filer.write(path, 'old');
  await filer.write('/b', '2');
  const a = await filer.reference(path);
  const b = await filer.reference('b');
  assert.ok(Object.isFrozen(a));
  assert.equal(a.uri, 'seaweedfs:///reports/' + encodeURIComponent(path.split('/').at(-1)));
  const input = JSON.parse(JSON.stringify([b, a, b]));
  const scan = filer.rangeSource(input);
  input[0].uri = a.uri;
  input.length = 0;
  seen.length = 0;
  assert.deepEqual(await values(scan()), ['2', 'old', '2']);
  assert.deepEqual(
    seen.map(([method, , tag]) => [method, tag]),
    [
      ['GET', b.eTag],
      ['GET', a.eTag],
      ['GET', b.eTag],
    ],
  );
  await filer.write(path, 'new');
  await assert.rejects(values(scan()), { status: 412 });
  await assert.rejects((await filer.openRangeFile(a)).readRange(0, 1), { status: 412 });
  assert.deepEqual(await values(filer.rangeSource([await filer.reference(path)])()), ['new']);
  assert.deepEqual(await values(filer.rangeSource([])()), []);
});

test('file references preserve origin, length and strong validators', async (t) => {
  const { filer, seen } = await fixture(t);
  await filer.write('/data', 'abcd');
  const saved = await filer.reference('/data');
  seen.length = 0;
  for (const uri of [
    'seaweedfs://other/data',
    'https://host/data',
    'seaweedfs:///a%2Fb',
    'seaweedfs:///a%3Fb?c',
    'seaweedfs:///a/../b',
    'seaweedfs:///bad%zz',
  ]) {
    await assert.rejects(filer.openRangeFile({ ...saved, uri }));
  }
  for (const eTag of ['*', 'unquoted', 'W/"a"', '"1", "2"', '"bad\nx"', 2, undefined]) {
    await assert.rejects(filer.openRangeFile({ ...saved, eTag }), /strong ETag/);
  }
  for (const size of [-1, 1.5, 2 ** 53]) {
    await assert.rejects(filer.openRangeFile({ ...saved, size }), /known size/);
  }
  assert.equal(seen.length, 0);
  await assert.rejects((await filer.openRangeFile({ ...saved, size: 5 })).read(0, 2), /changed/);
});

test('source and individual scan cancellation reach the reader', async (t) => {
  const { filer, seen } = await fixture(t);
  await filer.write('/v/a', 'a');
  const file = await filer.reference('/v/a');
  for (const input of [[file, file], '/v']) {
    const all = new AbortController();
    const one = new AbortController();
    const scan = filer.rangeSource(input, { signal: all.signal });
    const reader = (await scan({ signal: one.signal }).next()).value;
    one.abort();
    await assert.rejects(reader.read(0, 1), { name: 'AbortError' });
    assert.deepEqual(await values(scan()), typeof input === 'string' ? ['a'] : ['a', 'a']);
    all.abort();
    seen.length = 0;
    await assert.rejects(scan().next(), { name: 'AbortError' });
    assert.equal(seen.length, 0);
  }
});

test('weak ETags only match If-None-Match, including conditional writes', async (t) => {
  const { filer } = await fixture(t);
  await filer.write('/target', 'before');
  const { eTag } = await filer.reference('/target');
  const weak = 'W/' + eTag;
  await assert.rejects(filer.get('/target', { ifMatch: weak }), { status: 412 });
  assert.equal((await filer.get('/target', { ifNoneMatch: weak })).status, 304);
  for (const name of ['If-Match', 'If-None-Match']) {
    await assert.rejects(filer.write('/target', 'changed', { headers: { [name]: weak } }), { status: 412 });
  }
  assert.equal(String(await filer.read('/target', { ifMatch: '"alternate", ' + eTag })), 'before');
  await filer.write('/target', 'after', { headers: { 'If-Match': eTag } });
  assert.equal(String(await filer.read('/target')), 'after');
});
