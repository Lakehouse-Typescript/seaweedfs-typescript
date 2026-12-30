import { readParquet, readParquetMetadata, writeParquet } from 'parquet-typescript';
import { startSeaweedFS } from 'seaweedfs-typescript/server';

const server = await startSeaweedFS();
try {
  const schema = [
    { name: 'station', type: 'string' },
    { name: 'temperature', type: 'double' },
  ];
  const data = writeParquet(schema, [
    { station: 'Berlin', temperature: 16 },
    { station: 'Paris', temperature: 18 },
  ]);
  const { filer } = server.client;
  await filer.write('/weather/daily.parquet', data);
  const file = await filer.openRangeFile('/weather/daily.parquet');
  const metadata = await readParquetMetadata(file);
  console.log(String(metadata.rowCount) + ' stations');
  for (const row of await readParquet(file, { columns: ['station'] })) {
    console.log(row.station);
  }
} finally {
  await server.close();
}
