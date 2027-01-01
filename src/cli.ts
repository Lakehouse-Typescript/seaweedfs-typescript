#!/usr/bin/env node
import { createRequire } from 'node:module';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { SeaweedFS, type ByteRange } from './index.js';
import { integer } from './protocol.js';

const help = `SeaweedFS TypeScript

Usage:
  seaweedfs serve [--dir DIRECTORY] [--master-port 9333] [--volume-port 8080] [--filer-port 8888]
  seaweedfs status
  seaweedfs mkdir PATH
  seaweedfs put FILE PATH [--type MIME] [--ttl 1h] [--collection NAME]
  seaweedfs append FILE PATH
  seaweedfs get PATH [FILE] [--range 0-99] [--force]
  seaweedfs ls [PATH] [--recursive] [--limit 100]
  seaweedfs stat PATH
  seaweedfs cp SOURCE DESTINATION
  seaweedfs mv SOURCE DESTINATION
  seaweedfs rm PATH [--recursive]
  seaweedfs upload FILE [--type MIME] [--ttl 1h] [--collection NAME]
  seaweedfs download FID [FILE] [--range 0-99] [--force]
  seaweedfs delete-fid FID

Options:
  -h, --help  Show this help
  --version   Print the installed version

Example:
  seaweedfs get /reports/sales.csv - --range 0-9

Use - for stdin or stdout. Downloads default to stdout. Byte ranges include both ends.
Set --filer URL and --master URL or SEAWEEDFS_FILER and SEAWEEDFS_MASTER.
The local server binds to 127.0.0.1 and stores data in ./seaweed-data by default.`;

const text = { type: 'string' } as const;
const endpoints = { filer: text, master: text };
const writeFlags = { ...endpoints, type: text, ttl: text, collection: text };
const readFlags = { ...endpoints, range: text, force: { type: 'boolean' } as const };

function positional(items: string[], min: number, max: number): string[] {
  if (items.length < min || items.length > max) {
    throw new Error('Check the arguments with seaweedfs --help');
  }
  return items;
}

function range(value?: string): ByteRange | undefined {
  if (value === undefined) {
    return undefined;
  }
  const match = /^(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) {
    throw new Error('Expected a range such as 0-99, 100- or -50');
  }
  if (!match[1]) {
    return { suffix: integer(Number(match[2]), 'suffix', 1) };
  }
  return { start: Number(match[1]), end: match[2] ? Number(match[2]) : undefined };
}

function client(values: { master?: string; filer?: string }) {
  return new SeaweedFS({
    masterUrl: values.master ?? process.env.SEAWEEDFS_MASTER,
    filerUrl: values.filer ?? process.env.SEAWEEDFS_FILER,
  });
}

function print(value: unknown) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

async function serve(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: { dir: text, 'master-port': text, 'volume-port': text, 'filer-port': text },
  });
  positional(positionals, 0, 0);
  const { startSeaweedFS } = await import('./server/index.js');
  const server = await startSeaweedFS({
    directory: values.dir ?? './seaweed-data',
    masterPort: Number(values['master-port'] ?? 9333),
    volumePort: Number(values['volume-port'] ?? 8080),
    filerPort: Number(values['filer-port'] ?? 8888),
  });
  const stop = () => {
    void server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  print(server.urls);
}

async function upload(command: string): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: writeFlags,
    allowPositionals: true,
  });
  const count = command === 'upload' ? 1 : 2;
  positional(positionals, count, count);
  const file = positionals[0]!;
  if (file !== '-' && !(await stat(file)).isFile()) {
    throw new Error('Expected a regular file or -');
  }
  const { filer, volume } = client(values);
  const options = { contentType: values.type, ttl: values.ttl, collection: values.collection };
  async function* source() {
    yield* file === '-' ? process.stdin : createReadStream(file);
  }
  if (command === 'upload') {
    print(await volume.upload(source(), { ...options, filename: file === '-' ? undefined : basename(file) }));
  } else {
    print(await filer.write(positionals[1]!, source(), { ...options, append: command === 'append' }));
  }
}

async function download(command: string): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: readFlags,
    allowPositionals: true,
  });
  positional(positionals, 1, 2);
  const [source, target = '-'] = positionals;
  const { filer, volume } = client(values);
  const api = command === 'get' ? filer : volume;
  const response = await api.get(source!, { range: range(values.range) });
  if (!response.body) {
    throw new Error('Expected a download body');
  }
  if (target === '-') {
    await pipeline(response.body, process.stdout);
    return;
  }
  let temp: string | undefined;
  try {
    temp = await mkdtemp(join(dirname(target), '.seaweedfs-'));
    const file = join(temp, 'download');
    await pipeline(response.body, createWriteStream(file, { flags: 'wx' }));
    if (values.force) {
      await rename(file, target);
    } else {
      await link(file, target);
    }
  } finally {
    await response.body.cancel().catch(() => {});
    if (temp) {
      await rm(temp, { recursive: true, force: true });
    }
  }
}

async function paths(command: string): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: {
      ...endpoints,
      recursive: { type: 'boolean', short: 'r' },
      ...(command === 'ls' ? { limit: text } : {}),
    },
    allowPositionals: true,
  });
  const { filer } = client(values);
  if (command === 'rm') {
    positional(positionals, 1, 1);
    await filer.delete(positionals[0]!, { recursive: values.recursive });
    return;
  }
  positional(positionals, 0, 1);
  const opts = { limit: values.limit === undefined ? undefined : Number(values.limit) };
  const entries = values.recursive ? filer.walk(positionals[0], opts) : filer.list(positionals[0], opts);
  for await (const entry of entries) {
    print({ path: entry.path, directory: entry.isDirectory, size: entry.size, modified: entry.modified });
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === '--version' && process.argv.length === 3) {
    const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
    console.log(version);
    return;
  }
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      console.log(help);
      return;
    case 'serve':
      return serve();
    case 'put':
    case 'append':
    case 'upload':
      return upload(command);
    case 'download':
    case 'get':
      return download(command);
    case 'rm':
    case 'ls':
      return paths(command);
  }
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: endpoints,
    allowPositionals: true,
  });
  const { filer, master, volume } = client(values);
  const one = () => positional(positionals, 1, 1)[0]!;
  switch (command) {
    case 'status':
      positional(positionals, 0, 0);
      print(await master.status());
      return;
    case 'delete-fid':
      return volume.delete(one());
    case 'mkdir':
      return filer.mkdir(one());
    case 'stat':
      print(await filer.metadata(one()));
      return;
    case 'cp':
    case 'mv': {
      positional(positionals, 2, 2);
      const [from, to] = positionals;
      return command === 'cp' ? filer.copy(from!, to!) : filer.move(from!, to!);
    }
    default:
      throw new Error('Unknown command. Use seaweedfs --help');
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
