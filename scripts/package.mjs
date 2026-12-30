import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'seaweedfs-consumer-'));
function run(cmd, args, cwd = dir) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

try {
  const [pack] = JSON.parse(
    run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', dir], process.cwd()),
  );
  const paths = pack.files.map((file) => file.path);
  for (const path of [
    'dist/index.js',
    'dist/index.d.ts',
    'dist/cli.js',
    'dist/server/index.js',
    'dist/server/index.d.ts',
    'examples/quickstart.mjs',
    'README.md',
    'GUIDE.md',
    'FEATURES.md',
    'LICENSE',
    'NOTICE',
  ]) {
    assert.ok(paths.includes(path), 'Missing ' + path);
  }
  for (const name of paths) {
    assert.match(
      name,
      /^(dist\/.*\.(?:js|d\.ts)|examples\/.*\.mjs|README\.md|GUIDE\.md|FEATURES\.md|LICENSE|NOTICE|package\.json)$/,
    );
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', [
    'install',
    '--prefer-offline',
    '--ignore-scripts',
    '--no-fund',
    '--no-audit',
    join(dir, pack.filename),
  ]);
  const modules = join(dir, 'node_modules');
  const installed = join(modules, 'seaweedfs-typescript');
  const example = await readFile(join(installed, 'examples', 'quickstart.mjs'), 'utf8');
  await writeFile(join(dir, 'demo.mjs'), example);
  assert.equal(run(process.execPath, ['demo.mjs']), 'city,total\nsales.csv 30 bytes\nreport ready');
  assert.match(run(join(modules, '.bin', 'seaweedfs'), ['--help']), /seaweedfs serve/);
  run(process.execPath, [
    '--input-type=commonjs',
    '-e',
    "const { SeaweedFS } = require('seaweedfs-typescript'); new SeaweedFS();",
  ]);
  await mkdir(join(modules, '@types'), { recursive: true });
  await symlink(resolve('node_modules/@types/node'), join(modules, '@types/node'), 'junction');
  const types = (await readFile('test/types.ts', 'utf8'))
    .replace('../src/index.js', 'seaweedfs-typescript')
    .replace('../src/server/index.js', 'seaweedfs-typescript/server');
  await writeFile(join(dir, 'consumer.ts'), types);
  run(resolve('node_modules/.bin/tsc'), [
    '--module',
    'NodeNext',
    '--target',
    'ES2023',
    '--types',
    'node',
    '--lib',
    'ES2023',
    '--strict',
    '--noEmit',
    'consumer.ts',
  ]);
  console.log(
    'Verified',
    pack.filename,
    '(' + pack.size + ' bytes) with a clean install, ESM, CommonJS, CLI, and strict TypeScript.',
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
