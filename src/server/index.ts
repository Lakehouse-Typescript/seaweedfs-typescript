import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { SeaweedFS } from '../index.js';
import { integer } from '../protocol.js';
import { handle, type Services } from './routes.js';
import { Store } from './store.js';

export interface ServerOptions {
  /** Persist in this directory. Omit to create a fresh in-memory node. */
  directory?: string;
  /** Bind address for all three HTTP endpoints. Defaults to 127.0.0.1. */
  host?: string;
  /** A port of zero lets the OS choose a free port. This is the default for each endpoint. */
  masterPort?: number;
  volumePort?: number;
  filerPort?: number;
  /** Maximum bytes per upload. */
  maxUploadBytes?: number;
  /** Default number of bytes in a filer chunk. Defaults to 4 MiB. */
  chunkSize?: number;
  /** Current time in milliseconds since the Unix epoch. */
  now?: () => number;
}

export interface SeaweedServer extends AsyncDisposable {
  readonly urls: Readonly<Services>;
  readonly client: SeaweedFS;
  close(): Promise<void>;
}

async function listen(server: Server, host: string, port: number): Promise<string> {
  server.listen(integer(port, 'port', 0, 65535), host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP listener');
  }
  const ip = address.family === 'IPv6' ? '[' + address.address + ']' : address.address;
  return 'http://' + ip + ':' + address.port;
}

/** Start a single-node master, volume server and filer. All endpoints share one transactional store. */
export async function startSeaweedFS(options: ServerOptions = {}): Promise<SeaweedServer> {
  if (options.directory !== undefined && !options.directory.trim()) {
    throw new TypeError('Choose a storage directory or omit directory for in-memory storage');
  }
  const host = options.host ?? '127.0.0.1';
  const limits = {
    maxUploadBytes: integer(options.maxUploadBytes ?? Number.MAX_SAFE_INTEGER, 'maxUploadBytes'),
    chunkSize: integer(options.chunkSize ?? 4 * 1024 * 1024, 'chunkSize', 1),
  };
  const store = new Store(options.directory, options.now ?? Date.now);
  const urls: Services = { master: '', volume: '', filer: '' };
  const servers: Server[] = [];
  const ports = { volume: options.volumePort, master: options.masterPort, filer: options.filerPort };
  const pending = new Set<Promise<void>>();
  async function stop() {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    await Promise.allSettled(pending);
    store.db.close();
  }
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= stop());
  try {
    for (const service of ['volume', 'master', 'filer'] as const) {
      const server = createServer((request, response) => {
        const task = handle(service, request, response, store, limits, urls);
        pending.add(task);
        void task.finally(() => pending.delete(task));
      });
      servers.push(server);
      urls[service] = await listen(server, host, ports[service] ?? 0);
    }
    const client = new SeaweedFS({ masterUrl: urls.master, filerUrl: urls.filer });
    return { urls: Object.freeze(urls), client, close, [Symbol.asyncDispose]: close };
  } catch (error) {
    await close();
    throw error;
  }
}
