import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SeaweedFS } from 'seaweedfs-typescript';
import { contract } from '../test/contract.mjs';

async function ports() {
  const servers = Array.from({ length: 6 }, () => createServer());
  try {
    await Promise.all(servers.map((server) => once(server.listen(0, '127.0.0.1'), 'listening')));
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

test('upstream SeaweedFS HTTP contract', { timeout: 120000 }, async (t) => {
  const binary = process.env.WEED_BIN ? resolve(process.env.WEED_BIN) : 'weed';
  const dir = await mkdtemp(join(tmpdir(), 'sw-reference-'));
  const [master, volume, filer, masterGrpc, volumeGrpc, filerGrpc] = await ports();
  const child = spawn(
    binary,
    [
      'server',
      '-ip=127.0.0.1',
      '-ip.bind=127.0.0.1',
      '-master.telemetry=false',
      '-master.port=' + master,
      '-volume.port=' + volume,
      '-filer',
      '-filer.port=' + filer,
      '-master.port.grpc=' + masterGrpc,
      '-volume.port.grpc=' + volumeGrpc,
      '-filer.port.grpc=' + filerGrpc,
      '-filer.localSocket=' + join(dir, 'filer.sock'),
      '-grpc.localSocketDir=' + dir,
      '-master.volumeSizeLimitMB=64',
      '-volume.max=32',
      '-dir=' + dir,
    ],
    { cwd: dir, env: { ...process.env, HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let log = '';
  const capture = (data) => {
    log = (log + data).slice(-6000);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  const stopped = new Promise((resolve) => child.once('close', resolve));
  t.after(async () => {
    if (child.exitCode === null && child.pid) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      await stopped;
      clearTimeout(timer);
    }
    await rm(dir, { recursive: true, force: true });
  });
  await once(child, 'spawn');
  const client = new SeaweedFS({
    masterUrl: 'http://127.0.0.1:' + master,
    filerUrl: 'http://127.0.0.1:' + filer,
    timeoutMs: 20000,
  });
  const deadline = Date.now() + 60000;
  while (true) {
    try {
      await client.master.health();
      if (!(await client.master.topology()).Topology.DataCenters?.length) {
        throw new Error('Waiting for the volume to register');
      }
      await client.filer.listPage('/');
      break;
    } catch (error) {
      if (child.exitCode !== null || Date.now() > deadline) {
        throw new Error('Upstream startup failed\n' + log, { cause: error });
      }
      await delay(200);
    }
  }
  t.diagnostic(
    log.split('\n').find((line) => line.includes('Start Seaweed volume server')) ?? 'Upstream ready',
  );
  await contract(t, client);
});
