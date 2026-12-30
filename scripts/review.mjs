import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Exercise the package entry points together, including the local Parquet writer for empty reports.
const parent = fileURLToPath(new URL('../../', import.meta.url));
const work = await mkdtemp(join(tmpdir(), 'sales-consumer-'));
const npm = (cwd, args) =>
  execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

try {
  const dependencies = {};
  for (const project of ['parquet', 'daft', 'polars', 'omnigent', 'seaweedfs']) {
    const name = project + '-typescript';
    const folder = join(parent, name);
    npm(folder, ['run', 'build']);
    const archive = npm(folder, ['pack', '--silent', '--ignore-scripts', '--pack-destination', work]);
    dependencies[name] = 'file:' + archive;
  }
  await writeFile(
    join(work, 'package.json'),
    JSON.stringify({ private: true, type: 'module', dependencies }),
  );
  npm(work, ['install', '--ignore-scripts', '--no-fund', '--no-audit', '--prefer-offline']);
  for (const file of ['report-tools.mjs', 'review.mjs']) {
    await copyFile(new URL('../examples/' + file, import.meta.url), join(work, file));
  }
  execFileSync(process.execPath, ['review.mjs'], { cwd: work, stdio: 'inherit' });
} finally {
  await rm(work, { recursive: true, force: true });
}
