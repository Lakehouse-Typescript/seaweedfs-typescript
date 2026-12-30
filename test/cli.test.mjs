import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { SeaweedFS } from 'seaweedfs-typescript';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

async function serve(t, directory) {
  const child = spawn(
    process.execPath,
    [cli, 'serve', '--master-port', '0', '--volume-port', '0', '--filer-port', '0', '--dir', directory],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let errors = '';
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  const closed = once(child, 'close');
  async function stop(signal = 'SIGTERM') {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
    return closed;
  }
  t.after(() => stop());
  const lines = createInterface({ input: child.stdout });
  const line = await Promise.race([once(lines, 'line').then(([line]) => line), closed.then(() => undefined)]);
  assert.ok(line, errors);
  lines.close();
  const urls = JSON.parse(line);
  return { stop, urls, client: new SeaweedFS({ masterUrl: urls.master, filerUrl: urls.filer }) };
}

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sw-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function command(urls, dir, args, input) {
  const env = { ...process.env, SEAWEEDFS_MASTER: urls.master, SEAWEEDFS_FILER: urls.filer };
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [cli, ...args],
      { cwd: dir, encoding: 'buffer', env },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.toString()));
        } else {
          resolve(stdout);
        }
      },
    );
    child.stdin.end(input);
  });
}

test(
  'CLI pipes, files, tree commands, file IDs, and safe local replacement',
  { timeout: 30000 },
  async (t) => {
    const dir = await sandbox(t);
    const { urls, stop } = await serve(t, dir);
    const run = (...args) => command(urls, dir, args);
    const file = join(dir, 'file with spaces.bin');
    const original = Buffer.from([0, 1, 2, 3, 4, 255, 17]);
    await writeFile(file, original);
    assert.match(String(await run('--help')), /seaweedfs serve/);
    assert.equal(JSON.parse(await run('status')).IsLeader, true);
    await run('mkdir', '/work');
    assert.equal(JSON.parse(await run('put', file, '/work/x')).size, original.length);
    assert.deepEqual(await run('get', '/work/x'), original);
    assert.deepEqual(await run('get', '/work/x', '--range', '1-3'), original.subarray(1, 4));
    await command(urls, dir, ['append', '-', '/work/x'], Buffer.from([13, 10]));
    assert.equal(JSON.parse(await run('stat', '/work/x')).size, 9);
    await run('cp', '/work/x', '/work/y');
    await run('mv', '/work/y', '/work/a');
    const list = String(await run('ls', '/work', '--limit', '1'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).path);
    assert.deepEqual(list, ['/work/a', '/work/x']);
    await assert.rejects(run('get', '/work/a', file), /EEXIST/);
    assert.deepEqual(await readFile(file), original);
    assert.equal(
      (await readdir(dir)).some((name) => name.startsWith('.seaweedfs-')),
      false,
    );
    await run('get', '/work/a', file, '--force', '--range=-2');
    assert.deepEqual(await readFile(file), Buffer.from([13, 10]));
    await assert.rejects(run('get', '/missing', file, '--force'), /404/);
    assert.deepEqual(await readFile(file), Buffer.from([13, 10]));
    const { fid } = JSON.parse(await command(urls, dir, ['upload', '-'], original));
    assert.deepEqual(await run('download', fid), original);
    await run('delete-fid', fid);
    await assert.rejects(run('download', fid), /404/);
    await run('rm', '-r', '/work');
    assert.equal(String(await run('ls', '/')), '');
    await assert.rejects(run('rm', '/', '--recursive'), /reserved/);
    await assert.rejects(run('rm', '/work', '--typo'), /Unknown option/);
    await assert.rejects(run('get', '/work/a', '--range', 'abc'), /range/);
    await assert.rejects(run('mv', '/work'), /arguments/);
    assert.deepEqual(await stop(), [0, null]);
  },
);

test(
  'an interrupted upload survives process termination as the previous committed file',
  { timeout: 20000 },
  async (t) => {
    const dir = await sandbox(t);
    const first = await serve(t, dir);
    await first.client.filer.write('/record', 'committed');
    const req = request(first.urls.filer + '/record', {
      method: 'PUT',
      headers: { 'Content-Length': 8 * 1024 * 1024 },
    });
    req.on('error', () => {});
    await new Promise((resolve) => req.write(Buffer.alloc(4 * 1024 * 1024, 0x51), resolve));
    assert.equal((await first.client.filer.read('/record')).toString(), 'committed');
    await first.stop('SIGKILL');
    req.destroy();
    const second = await serve(t, dir);
    assert.equal((await second.client.filer.read('/record')).toString(), 'committed');
    await second.client.filer.append('/record', ' again');
    assert.equal((await second.client.filer.read('/record')).toString(), 'committed again');
    await second.stop();
    const db = new DatabaseSync(join(dir, 'seaweedfs.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(
        db
          .prepare(
            'SELECT COUNT(*) AS n FROM payloads WHERE NOT EXISTS (SELECT 1 FROM needles WHERE body=payloads.id)',
          )
          .get().n,
        0,
      );
    } finally {
      db.close();
    }
  },
);
