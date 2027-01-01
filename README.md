# SeaweedFS TypeScript

Stream files to SeaweedFS by path or file ID. Use the Node.js client with an existing cluster, or start a
single-node TypeScript server with in-memory or persistent storage.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#run-locally) · [Guide](https://github.com/Lakehouse-Typescript/seaweedfs-typescript/blob/main/GUIDE.md) · [HTTP compatibility](https://github.com/Lakehouse-Typescript/seaweedfs-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) ·
[Notice](NOTICE)

## Quick start

Run the [CSV and file ID example](examples/quickstart.mjs) from the repository root. It starts a temporary server, writes a
CSV, appends a row, reads the header, and stores a message by file ID.

```sh
npm ci
npm run demo
```

```text
city,total
sales.csv 30 bytes
report ready
```

## Connect to SeaweedFS

[Install from source](#install-from-source) to use this checkout in another project. TypeScript users can install `@types/node` for Node.js
types.

```ts
import { SeaweedFS } from 'seaweedfs-typescript';

const { filer } = new SeaweedFS({
  filerUrl: 'http://127.0.0.1:8888',
  masterUrl: 'http://127.0.0.1:9333',
});

await filer.write('/reports/sales.csv', 'city,total\nBerlin,42\n', { contentType: 'text/csv' });
const header = await filer.read('/reports/sales.csv', { range: { start: 0, end: 9 } });
console.log(header.toString()); // city,total

for await (const entry of filer.list('/reports', { namePattern: '*.csv' })) {
  console.log(entry.path, entry.size);
}
```

## Review a Parquet export

The [sales example](examples/review.mjs) writes two partitions with Polars, saves an Omnigent approval, then
restarts and streams the approved orders through Daft. Polars reads the resulting file versions directly from
the saved receipts. See [versioned scans](GUIDE.md#share-file-versions-between-queries) for the setup and the
differences between a live directory and a fixed list of inputs.

## Run locally

Run `node dist/cli.js --help` for storage and network options, or `node dist/cli.js --version` for the installed version.

In the range request below, both endpoints count. The first ten bytes spell `city,total`.

Start a persistent node from the repository with `npm run build` followed by
`node dist/cli.js serve --dir ./seaweed-data`. The server listens on loopback. In another terminal, run these
commands from the same checkout.

```sh
printf 'city,total\nBerlin,42\n' | node dist/cli.js put - /reports/sales.csv
node dist/cli.js ls /reports
node dist/cli.js get /reports/sales.csv --range 0-9
```

Use `npx seaweedfs` in a project with the package installed. See the [CLI guide](GUIDE.md#command-line) for
downloads, direct uploads and remote endpoint configuration.

[Stream a large file](GUIDE.md#stream-files) · [Read Parquet ranges](GUIDE.md#read-parquet-ranges) ·
[Reserve file IDs](GUIDE.md#use-file-ids) · [Run the local checks](GUIDE.md#development)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `seaweedfs`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `seaweedfs` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/seaweedfs" --version
```
