# SeaweedFS TypeScript guide

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#run-locally) · [Features](FEATURES.md)

[Choose an address](#choose-an-address) · [Stream files](#stream-files) · [Inspect and organize files](#inspect-and-organize-files) · [Use file IDs](#use-file-ids) · [Read Parquet ranges](#read-parquet-ranges) · [Scan a directory or replay a selection](#scan-a-directory-or-replay-a-selection) · [Configure requests](#configure-requests) · [Embed a server](#embed-a-server) · [Command line](#command-line) · [Development](#development)

## Choose an address

Use a Filer path for a named file that belongs in a directory. Use a file ID for an object you want to address
directly through a volume server. Save the file ID returned by the upload. The master resolves the current
volume location on each subsequent operation.

```ts
import { SeaweedFS } from 'seaweedfs-typescript';

const { filer, master, volume } = new SeaweedFS({
  filerUrl: 'http://127.0.0.1:8888',
  masterUrl: 'http://127.0.0.1:9333',
  timeoutMs: 30_000,
});
```

Both endpoints accept a path prefix. Pass literal, decoded paths such as `/photos/July 5 #1.jpg`. The client
encodes each segment and treats a relative path as rooted at `/`. A TTL uses minutes (`m`), hours (`h`), days
(`d`), weeks (`w`), months (`M`) or years (`y`).

## Stream files

`write` accepts a string, `Uint8Array`, `Buffer`, `ArrayBuffer`, `Blob`, a web byte stream, or an async
iterable such as `createReadStream`. Use `get` for a streaming `Response`. Consume or cancel its body. `read`
collects the requested bytes in a `Buffer`.

```ts
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const path = '/backups/events.bin';
await filer.write(path, createReadStream('events.bin'), {
  collection: 'backups',
  maxMB: 4,
  fsync: true,
  tags: { Owner: 'reports' },
});

const response = await filer.get(path);
if (response.body) {
  await pipeline(response.body, createWriteStream('restored.bin', { flags: 'wx' }));
}
```

Use `append` to add data. A positive `offset` overwrites bytes at that location and preserves the surrounding
data. As in SeaweedFS 4.59, `offset: 0` replaces the whole file. Read ranges use inclusive endpoints. A suffix
selects bytes from the end of the file.

```ts
await filer.write('/log', 'first\n');
await filer.append('/log', 'second\n');
await filer.write('/log', 'SECOND', { offset: 6 });
const tail = await filer.read('/log', { range: { suffix: 7 } });
console.log(tail.toString().trim()); // SECOND
```

Use `contentMd5` with a base64 digest for upload verification. For a small file, `saveInside: true` stores the
bytes in the Filer metadata. A regular append promotes inline content to chunks as needed.

## Inspect and organize files

`stat` sends HEAD and returns HTTP metadata, including the quoted ETag and lower-case tag keys. `metadata`
returns a Filer entry with its mode, directory flag, timestamps, chunks, and original fields in `raw`. Large
JSON integers such as nanosecond timestamps retain their precision as decimal strings.

```ts
await filer.mkdir('/archive', { mode: 0o750 });
await filer.setTags('/log', { Team: 'platform' });
console.log((await filer.stat('/log')).tags.team);
await filer.copy('/log', '/archive/log');
await filer.move('/archive/log', '/archive/yesterday.log');
await filer.deleteTags('/log', ['Team']);
```

`list` follows each page's `lastFileName` cursor. Use `listPage` to save a cursor between calls. `walk` visits
descendants depth first. The `limit` option sets the page size. A directory with children requires
`delete(path, { recursive: true })`.

```ts
for await (const entry of filer.list('/archive', { limit: 100, namePattern: '*.log' })) {
  console.log(entry.path, entry.size);
}
```

## Use file IDs

`volume.upload` assigns an ID and sends the bytes directly to the selected volume. `master.submit` sends one
file through the master. For a batch, `master.assign` reserves consecutive keys. Use the returned count and
`assignedFileId` to address each one.

```ts
import { assignedFileId } from 'seaweedfs-typescript';

const batch = await master.assign({ count: 2, collection: 'receipts' });
for (let i = 0; i < batch.count; i++) {
  const fid = assignedFileId(batch, i);
  await volume.write(fid, 'receipt ' + i, { filename: 'receipt-' + i + '.txt' });
  console.log(fid, (await volume.read(fid)).toString());
}
```

Use `parseFileId` to read the volume number, 64-bit `bigint` key and cookie. `formatFileId` formats the
canonical ID. `master.lookup(fid, { read: true })` resolves read locations. `volume.health(location)` and
`volume.status(location)` query the selected node. Use `master.health()`, `master.status()` and
`master.topology()` for cluster information.

## Read Parquet ranges

`filer.openRangeFile(path)` and `volume.openRangeFile(fid)` provide `size`, `eTag` and two equivalent methods,
`read(offset, length, signal?)` and `readRange(offset, length, signal?)`. Both take a byte count. Each read
checks the original ETag, total size and returned byte count. Reopen the file after an intentional
replacement.

The [Parquet example](examples/parquet.mjs) writes a file, reads its metadata and projects one column. Run
`npm run demo:parquet` in this checkout. In a separate application, install `parquet-typescript` for the
reader.

```ts
import { readParquetMetadata } from 'parquet-typescript';

const file = await filer.openRangeFile('/weather/daily.parquet');
const { rowCount } = await readParquetMetadata(file);
console.log(rowCount);
```

### Share file versions between queries

`rangeSource` returns a reusable function accepted by Polars `scanParquet` and Daft `readParquet`. Each action
starts a fresh iterator. A directory scan lists files on demand. The example visits nested directories in
depth-first order, requesting up to 100 entries per page.

```ts
import { scanParquet } from 'polars-typescript';
import { readParquet } from 'daft-typescript';

const live = filer.rangeSource('/orders', { suffix: '.parquet', recursive: true, limit: 100 });
const preview = await scanParquet(live).select('order_id').head(5).collect();
const rows = await readParquet(live).select('order_id').head(5);
```

Use `reference` to remember the file version at review time. Each reference contains a filer-relative
`seaweedfs:///` URI, a byte count and the quoted HTTP ETag. Keep the same logical filer when reopening a
reference. A scan of saved references preserves their order and skips the initial HEAD requests. Each nonempty
read checks the stored ETag and length. Replacing a file makes the next read of its old version fail. Capture
references to immutable paths for a repeatable report. Each path is captured separately.

```ts
const files = await Promise.all(
  ['/orders/a.parquet', '/orders/b.parquet'].map((path) => filer.reference(path)),
);
const saved = JSON.stringify(files);
const approved = filer.rangeSource(JSON.parse(saved));
const orders = await scanParquet(approved).collect();
```

The [report tool](examples/report-tools.mjs) streams Daft output into a temporary path, checks its Parquet
footer, moves it to a unique destination and records a receipt with the row count and SHA-256 digest. Pass
`runtime.artifacts(sessionId)` directly to `filer.rangeSource` to scan the saved outputs. The example uses a
local review function and SQLite. File publication and receipt storage commit separately. Keep the turn ID for
reconciliation if the process exits between those steps.

Run `npm run demo:review` with sibling checkouts of `parquet-typescript`, `polars-typescript`,
`daft-typescript` and `omnigent-typescript`. Run `npm ci` in each checkout first. The command builds all five
local packages and runs a temporary consumer. The workspace Parquet writer records the row group element type
even for an empty result, which allows native Daft to read those files.

## Scan a directory or replay a selection

Call `filer.rangeSource('/weather', { suffix: '.parquet', recursive: true })` to create a function that lists
matching files each time you call it. The iterator fetches pages as you read.

To replay a specific selection, save each file's URI, size and ETag with `reference()`. The references
round-trip through JSON and resolve against the configured Filer. Reads check the saved version and report a
change if the path has been replaced. Keep the original files available for as long as you need to replay
them.

```ts
const daily = await filer.reference('/weather/daily.parquet');
const selected = filer.rangeSource([daily]);
for await (const file of selected()) {
  console.log((await readParquetMetadata(file)).rowCount);
}
```

The optional [sales report](examples/review.mjs) saves a selection, resumes a pending review and publishes a
Parquet file. To run it, make `polars-typescript`, `daft-typescript`, `omnigent-typescript` and
`parquet-typescript` available in your project, then run `node examples/review.mjs`. The example checks the
totals for Berlin and Tokyo.

## Configure requests

- `headers` in the client constructor goes to the master and Filer. Set `volumeHeaders` separately for
  discovered volume servers. Scoped authorization returned by the master takes precedence on the volume.
- `preferPublicUrl: true` selects the public address when present. Use `volumeUrl(location)` for custom
  routing. Bare volume hosts inherit the master scheme.
- Supply `fetch` for custom transport. `timeoutMs` applies to each HTTP request, including its body. Pass an
  `AbortSignal` as `signal` to cancel an operation.
- Volume GET and HEAD can try another returned replica after a transport failure, 404 or server error. Writes
  are sent once. After an interrupted append, inspect the destination before retrying.
- For conditional reads, pass `ifNoneMatch` to `get` and handle status 304 before consuming the body.
  `SeaweedFSError` exposes `status`, `method`, `url` and `notFound`. Network and cancellation errors preserve
  the underlying Fetch behavior.

## Embed a server

```ts
import { startSeaweedFS } from 'seaweedfs-typescript/server';

const server = await startSeaweedFS({ directory: './seaweed-data' });
try {
  console.log(server.urls);
  await server.client.filer.write('/messages/one', 'hello');
} finally {
  await server.close();
}
```

Omit `directory` for an in-memory database. The API binds three loopback listeners on available ports. Set
`masterPort`, `volumePort` and `filerPort` to choose fixed ports. `chunkSize` controls the default Filer chunk
size in bytes and `maxUploadBytes` caps each uploaded file. The server also implements `Symbol.asyncDispose`.

Each persistent node owns one SQLite database in the selected directory. Run one process per directory.
Uploads stage blocks before a transaction publishes the new metadata. Open downloads retain the original
blocks until they finish. Copies use independent file IDs and share immutable blocks. Recovery reclaims
unpublished data on startup. Expiration runs when requests reach the server.

Use this single-node service on a trusted local network. Its HTTP endpoints allow direct read and write
access. Keep the default loopback binding or put an authenticated gateway in front of it. Use an upstream
cluster for distributed placement and replication. The local storage format is specific to this package.
Exchange files with other nodes through HTTP.

## Command line

Run `seaweedfs --help` for the command list. The server defaults to ports 9333, 8080 and 8888. Start it with
`seaweedfs serve --dir ./seaweed-data`. Use `--filer` and `--master` or the `SEAWEEDFS_FILER` and
`SEAWEEDFS_MASTER` environment variables to select an existing service.

```sh
seaweedfs put ./events.bin /backups/events.bin
seaweedfs ls /backups --recursive
seaweedfs get /backups/events.bin ./restored.bin
seaweedfs upload ./events.bin
```

`upload` prints a JSON receipt. Pass its `fid` to `download`. Use `-` for standard input or output. Downloads
publish a local file after the transfer completes. An existing destination requires `--force`. `--range 0-99`
reads the first 100 bytes and `--range=-100` reads the last 100.

## Development

| Command                                         | What it checks                                                                      |
| ----------------------------------------------- | ----------------------------------------------------------------------------------- |
| `npm run check`                                 | Formatting, lint, strict types, local tests and a clean installation of the archive |
| `npm run test:streaming`                        | A 128 MiB plus 17 byte round trip and checksum under a 48 MiB JavaScript heap       |
| `WEED_BIN=/path/to/weed npm run test:reference` | The shared HTTP suite against a temporary upstream server                           |
| `npm run demo`                                  | In-memory CSV and volume example                                                    |
| `npm run demo:parquet`                          | Column projection over HTTP ranges                                                  |

The reference runner uses a local `weed` executable, private temporary data, and available loopback ports. It
stops the process and removes the temporary data after the suite. The reference version is
[SeaweedFS 4.59](https://github.com/seaweedfs/seaweedfs/releases/tag/4.59).
