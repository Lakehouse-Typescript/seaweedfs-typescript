import { startSeaweedFS } from 'seaweedfs-typescript/server';

const server = await startSeaweedFS();
try {
  const { filer, volume } = server.client;
  const path = '/reports/sales.csv';
  await filer.write(path, 'city,total\nBerlin,42\n', { contentType: 'text/csv' });
  await filer.append(path, 'Paris,17\n');

  const header = await filer.read(path, { range: { start: 0, end: 9 } });
  console.log(header.toString());
  for await (const entry of filer.list('/reports')) {
    console.log(entry.name, entry.size, 'bytes');
  }

  const { fid } = await volume.upload('report ready');
  console.log((await volume.read(fid)).toString());
} finally {
  await server.close();
}
