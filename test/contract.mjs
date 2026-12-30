import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { assignedFileId, parseFileId, formatFileId, SeaweedFSError } from 'seaweedfs-typescript';

const md5 = (data) => createHash('md5').update(data).digest('base64');
const missing = (error) => error instanceof SeaweedFSError && error.notFound;

export async function contract(t, { master, filer, volume }) {
  const dir = '/typescript-' + randomUUID();
  await filer.mkdir(dir);

  await t.test('master health, leadership and topology', async () => {
    await master.health();
    assert.equal((await master.status()).IsLeader, true);
    assert.ok((await master.topology()).Topology.DataCenters.length);
    await assert.rejects(master.lookup(987654321), missing);
  });

  await t.test('empty directories and zero-byte files', async () => {
    const path = dir + '/empty';
    await filer.mkdir(path, { mode: 0o750 });
    const folder = await filer.metadata(path);
    assert.equal(folder.isDirectory, true);
    assert.equal(folder.mode & 0o777, 0o750);
    assert.deepEqual((await filer.listPage(path)).entries, []);
    assert.equal((await filer.write(path + '/file', '')).size, 0);
    assert.equal((await filer.read(path + '/file')).length, 0);
    assert.equal((await filer.stat(path + '/file')).size, 0);
    await filer.delete(path + '/file');
    await filer.delete(path);
    assert.equal(await filer.exists(path), false);
  });

  await t.test('literal names, streamed binary, ranges, ETags, and timestamps', async () => {
    const path = dir + '/logs/é #?%2F+ &.bin';
    const body = Buffer.from([0, 255, 1, 99, 0, 2, 3, 4, 5, 6, 7, 8]);
    const result = await filer.write(path, Readable.from([body.subarray(0, 3), body.subarray(3)]), {
      mode: 0o640,
      contentType: 'application/octet-stream',
      contentMd5: md5(body),
      tags: { project: 'lake' },
    });
    assert.equal(result.size, body.length);
    const stat = await filer.stat(path);
    assert.equal(stat.size, body.length);
    assert.equal(stat.tags.project, 'lake');
    assert.ok(stat.lastModified instanceof Date);
    assert.ok(stat.eTag);
    const entry = await filer.metadata(path);
    assert.equal(entry.path, path);
    assert.equal(entry.mode & 0o777, 0o640);
    assert.equal(entry.size, body.length);
    assert.deepEqual(await filer.read(path), body);
    for (const [range, expected] of [
      [{ start: 0, end: 0 }, body.subarray(0, 1)],
      [{ start: 2, end: 7 }, body.subarray(2, 8)],
      [{ start: 7 }, body.subarray(7)],
      [{ start: 3, end: 100 }, body.subarray(3)],
      [{ suffix: 4 }, body.subarray(-4)],
    ]) {
      assert.deepEqual(await filer.read(path, { range }), expected);
    }
    assert.equal((await filer.get(path, { ifNoneMatch: stat.eTag })).status, 304);
    await assert.rejects(filer.read(path, { range: { start: 50 } }), { status: 416 });
    await assert.rejects(filer.read(dir + '/missing'), missing);
  });

  await t.test('append, offset overwrite and direct reads of filer chunks', async () => {
    const path = dir + '/chunks/data';
    await filer.write(path, 'abcdefghij', { contentType: 'text/plain' });
    assert.equal((await filer.append(path, 'klm')).size, 13);
    assert.equal((await filer.read(path, { range: { start: 8, end: 11 } })).toString(), 'ijkl');
    const entry = await filer.metadata(path);
    assert.equal(entry.chunks.length, 2);
    assert.equal((await volume.read(entry.chunks[0].file_id)).toString(), 'abcdefghij');
    assert.equal((await volume.read(entry.chunks[1].file_id)).toString(), 'klm');
    await filer.write(path, '1234', { offset: 8 });
    assert.equal((await filer.read(path)).toString(), 'abcdefgh1234m');
    await filer.write(path, 'new', { offset: 0 });
    assert.equal((await filer.read(path)).toString(), 'new');
  });

  await t.test('inline files, server-side copies and promotion to chunks on append', async () => {
    const path = dir + '/small.txt';
    await filer.write(path, 'small', { saveInside: true });
    const entry = await filer.metadata(path);
    assert.equal(entry.raw.Content, Buffer.from('small').toString('base64'));
    assert.equal(entry.chunks.length, 0);
    assert.equal((await filer.read(path, { range: { start: 1, end: 2 } })).toString(), 'ma');
    await assert.rejects(filer.write(path, 'X', { offset: 1 }), { status: 400 });
    await filer.copy(path, path + '.backup');
    await filer.append(path, ' file');
    assert.equal((await filer.read(path)).toString(), 'small file');
    assert.equal((await filer.read(path + '.backup')).toString(), 'small');
    assert.ok((await filer.metadata(path)).chunks.length);
  });

  await t.test('metadata tags, independent copies, and directory moves', async () => {
    const from = dir + '/old/a b+%.txt';
    const copy = dir + '/old/copy.txt';
    await filer.write(from, 'keep me', { tags: { Owner: 'lab' } });
    await filer.setTags(from, { Team: 'infra' });
    assert.equal((await filer.stat(from)).tags.team, 'infra');
    await filer.deleteTags(from, ['Team']);
    assert.equal((await filer.stat(from)).tags.team, undefined);
    assert.equal((await filer.stat(from)).tags.owner, 'lab');
    await filer.deleteTags(from);
    assert.equal((await filer.stat(from)).tags.owner, undefined);
    await filer.copy(from, copy);
    await filer.write(from, 'changed');
    await filer.move(dir + '/old', dir + '/new');
    assert.equal((await filer.read(dir + '/new/copy.txt')).toString(), 'keep me');
    assert.equal(await filer.exists(from), false);
    await filer.delete(dir + '/new', { recursive: true });
    assert.equal(await filer.exists(dir + '/new/copy.txt'), false);
  });

  await t.test('directory cursors, filters, and recursive walks', async () => {
    const root = dir + '/pages';
    const names = ['a.csv', 'b.csv', 'data.json', 'z.csv', 'é.csv'];
    for (const name of names) {
      await filer.write(root + '/' + name, name);
    }
    const page = await filer.listPage(root, { limit: 2 });
    assert.equal(page.lastFileName, 'b.csv');
    assert.equal(page.hasMore, true);
    const list = async (options) => (await Array.fromAsync(filer.list(root, options))).map((e) => e.name);
    assert.deepEqual(await list({ limit: 2 }), names);
    assert.deepEqual(await list({ lastFileName: 'b.csv', limit: 1 }), names.slice(2));
    assert.deepEqual(await list({ namePattern: '*.csv', namePatternExclude: 'b*' }), [
      'a.csv',
      'z.csv',
      'é.csv',
    ]);
    await filer.write(root + '/folder/child', 'a');
    const entries = await Array.fromAsync(filer.walk(root, { limit: 2 }));
    assert.ok(entries.find((e) => e.path === root + '/folder')?.isDirectory);
    assert.equal(entries.filter((e) => !e.isDirectory).length, 6);
  });

  await t.test('master reservations, file ID suffixes, direct uploads and deletion', async () => {
    const assignment = await master.assign({ count: 3, replication: '000' });
    assert.equal(assignment.count, 3);
    const id = parseFileId(assignment.fid);
    const locations = await master.lookup(id.volumeId);
    assert.ok(locations.locations.some((server) => server.url === assignment.url));
    for (let i = 0; i < assignment.count; i++) {
      const fid = assignedFileId(assignment, i);
      const body = Buffer.from('object-' + i);
      const result = await volume.write(i === 0 ? assignment : fid, body, {
        filename: 'part ' + i + ' ✓.bin',
      });
      assert.equal(result.size, body.length);
      assert.equal(result.name, 'part ' + i + ' ✓.bin');
      assert.equal((await volume.stat(fid)).size, body.length);
      assert.deepEqual(await volume.read(formatFileId({ ...id, key: id.key + BigInt(i) })), body);
      assert.deepEqual(await volume.read(fid, { range: { start: 1, end: 3 } }), body.subarray(1, 4));
      await volume.delete(fid);
      await assert.rejects(volume.read(fid), missing);
    }
  });

  await t.test('form-encoded volume data keeps every byte', async () => {
    const data = 'a=123&b=two+words%21';
    const options = { contentType: 'application/x-www-form-urlencoded', filename: 'payload.txt' };
    const body = Readable.from([Buffer.from(data.slice(0, 5)), Buffer.from(data.slice(5))]);
    const result = await volume.upload(body, options);
    assert.equal(result.size, Buffer.byteLength(data));
    assert.equal(result.name, options.filename);
    assert.equal((await volume.read(result.fid)).toString(), data);
    await volume.delete(result.fid);
  });

  await t.test('versioned sources replay saved paths and detect replacements', async () => {
    const root = dir + '/dataset';
    const path = root + '/São Paulo + 20%.parquet';
    await filer.write(path, 'first');
    await filer.write(root + '/note.txt', 'notes');
    const saved = await filer.reference(path);
    const read = async (source) => {
      const result = [];
      for await (const file of source()) {
        result.push(String(await file.readRange(0, file.size)));
      }
      return result;
    };
    const pinned = filer.rangeSource(JSON.parse(JSON.stringify([saved])));
    const live = filer.rangeSource(root, { suffix: '.parquet', limit: 1 });
    assert.deepEqual(await read(pinned), ['first']);
    assert.deepEqual(await read(live), ['first']);
    await filer.write(path, 'later');
    await assert.rejects(read(pinned), /412|changed/);
    assert.deepEqual(await read(live), ['later']);
  });

  await t.test('range files validate length, cancellation and object replacement', async () => {
    const path = dir + '/range.bin';
    await filer.write(path, '0123456789');
    const { fid } = await volume.upload('0123456789');
    for (const file of [await filer.openRangeFile(path), await volume.openRangeFile(fid)]) {
      assert.equal(file.size, 10);
      assert.equal((await file.read(2, 3)).toString(), '234');
      assert.equal((await file.readRange(10, 0)).length, 0);
      await assert.rejects(file.read(10, 1), RangeError);
      await assert.rejects(file.read(0, 1, AbortSignal.abort()), { name: 'AbortError' });
    }
    const first = await filer.openRangeFile(path);
    await filer.write(path, 'abcdefghij');
    await assert.rejects(first.read(2, 3), /412|changed/);
    await volume.delete(fid);
  });

  await t.test('master submission, volume status and health', async () => {
    const result = await master.submit('via master', {
      filename: 'hello world.txt',
      contentType: 'text/plain',
    });
    assert.equal(result.fileName, 'hello world.txt');
    assert.equal(result.size, 10);
    assert.ok(result.fileUrl.endsWith('/' + result.fid));
    const { volumeId } = parseFileId(result.fid);
    const { locations } = await master.lookup(volumeId);
    await volume.health(locations[0]);
    const status = await volume.status(locations[0]);
    assert.ok(status.Volumes.some((v) => v.Id === volumeId));
    assert.equal((await volume.read(result.fid)).toString(), 'via master');
    await volume.delete(result.fid);
  });

  await t.test('CRC32C, streamed upload, and unchanged response', async () => {
    const { fid, eTag } = await volume.upload(Readable.from([Buffer.from('abc'), Buffer.from('def')]), {
      filename: 'same.bin',
    });
    assert.equal(eTag, '53bceff1');
    const same = await volume.write(fid, 'abcdef', { filename: 'same.bin' });
    assert.equal(same.unchanged, true);
    assert.equal(await (await volume.get(fid)).text(), 'abcdef');
    await volume.delete(fid);
  });

  await t.test('multi-megabyte upload, chunk boundaries and exact binary download', async () => {
    const data = Buffer.alloc(2 * 1024 * 1024 + 137);
    for (let i = 0; i < data.length; i++) {
      data[i] = (i * 31 + (i >>> 16)) & 255;
    }
    const path = dir + '/large.bin';
    await filer.write(path, data, { maxMB: 1 });
    const entry = await filer.metadata(path);
    assert.equal(entry.chunks.length, 3);
    assert.deepEqual(
      await filer.read(path, { range: { start: 1048574, end: 1048581 } }),
      data.subarray(1048574, 1048582),
    );
    assert.deepEqual(await filer.read(path), data);
  });
  await filer.delete(dir, { recursive: true });
}
