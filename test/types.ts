import { Readable } from 'node:stream';
import {
  SeaweedFS,
  assignedFileId,
  parseFileId,
  type FileId,
  type FileReference,
  type RangeSource,
  type RangeFile,
  type UploadBody,
} from '../src/index.js';
import { startSeaweedFS, type SeaweedServer } from '../src/server/index.js';

export async function useStorage() {
  const node: SeaweedServer = await startSeaweedFS({ chunkSize: 1024 });
  try {
    const { filer, master, volume } = new SeaweedFS({
      masterUrl: new URL(node.urls.master),
      filerUrl: node.urls.filer,
      headers: new Headers({ 'X-Test': 'ok' }),
      volumeUrl: ({ url }) => 'http://' + url,
    });
    const source: UploadBody = Readable.from([Buffer.from('bytes')]);
    await filer.write('/data', source, { mode: 0o600, contentType: 'application/octet-stream' });
    const file: RangeFile = await filer.openRangeFile('/data');
    const version: FileReference = await filer.reference('/data');
    const replay: RangeSource = filer.rangeSource([version]);
    const live: RangeSource = filer.rangeSource('/', { suffix: '.parquet', recursive: true });
    const open: RangeFile = await filer.openRangeFile(version);
    const data: Buffer = await file.read(1, 2);
    const assignment = await master.assign({ count: 2 });
    const fid = assignedFileId(assignment, 1);
    const parsed: FileId = parseFileId(fid);
    await volume.write(fid, data);
    const response: Response = await volume.get(fid, { range: { suffix: 1 } });
    await response.body?.cancel();
    const entries: string[] = [];
    for await (const entry of filer.walk()) {
      entries.push(entry.path);
    }
    return { key: parsed.key, entries, live, replay, open };
  } finally {
    await node.close();
  }
}
