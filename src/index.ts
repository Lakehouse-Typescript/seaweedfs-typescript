import { FilerClient } from './client/filer.js';
import { MasterClient } from './client/master.js';
import { VolumeClient } from './client/volume.js';
import type { ClientOptions } from './client/types.js';

export { FilerClient, MasterClient, VolumeClient };
export { SeaweedFSError } from './client/http.js';
export { assignedFileId, parseFileId, formatFileId, type FileId, type FileIdRange } from './protocol.js';
export type { RangeFile } from './client/range-file.js';
export type { FileReference, RangeSource, RangeSourceOptions } from './client/range-source.js';
export type * from './client/types.js';

export class SeaweedFS {
  readonly filer: FilerClient;
  readonly master: MasterClient;
  readonly volume: VolumeClient;

  constructor(options: ClientOptions = {}) {
    this.filer = new FilerClient(options);
    this.master = new MasterClient(options);
    this.volume = new VolumeClient(options);
  }
}
